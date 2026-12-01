package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"embed"
	"encoding/csv"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode"
)

//go:embed dist/*
var assets embed.FS

type Config struct{ BaseURL, Model, Key, Provider string }
type App struct {
	mu        sync.Mutex
	configMu  sync.RWMutex
	state     State
	file      string
	config    Config
	ollamaURL string
	client    *http.Client
	aiSlots   chan struct{}
	auth      *ChatGPTAuth
	bank      *BankConnection
	gate      rateGate
}

func env(k, f string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return f
}
func loadEnv(path string) error {
	b, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	for _, line := range strings.Split(string(b), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		k, v, ok := strings.Cut(line, "=")
		k = strings.TrimSpace(k)
		if _, exists := os.LookupEnv(k); ok && !exists {
			if err := os.Setenv(k, strings.Trim(strings.TrimSpace(v), "\"'")); err != nil {
				return fmt.Errorf("invalid environment variable %q: %w", k, err)
			}
		}
	}
	return nil
}
func newApp(file string, c Config) (*App, error) {
	workspace := env("RITM_WORKSPACE", "demo")
	if workspace != "demo" && workspace != "live" {
		return nil, errors.New("RITM_WORKSPACE must be demo or live")
	}
	a := &App{
		state: initialState(), file: file, config: c,
		ollamaURL: strings.TrimRight(env("OLLAMA_BASE_URL", "http://127.0.0.1:11434/v1"), "/"),
		client:    &http.Client{Timeout: 90 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }},
		aiSlots:   make(chan struct{}, 3),
	}
	if workspace == "live" {
		a.state = emptyWorkspace()
	}
	a.auth = newChatGPTAuth(filepath.Join(filepath.Dir(file), "chatgpt-host.json"))
	a.bank = newBank()
	if file != "" {
		b, err := os.ReadFile(file)
		if err == nil {
			// Decode into the demo defaults for older files, but check the stored workspace independently.
			var metadata struct{ Live bool }
			if err = json.Unmarshal(b, &metadata); err != nil {
				return nil, fmt.Errorf("invalid state file: %w", err)
			}
			if metadata.Live != a.state.Live {
				return nil, errors.New("state belongs to a different workspace; use a different DATA_FILE or Compose project")
			}
			if err = json.Unmarshal(b, &a.state); err != nil {
				return nil, fmt.Errorf("invalid state file: %w", err)
			}
			a.state.ReferenceDate = ""
			if a.state.Version < 2 {
				a.state.Version = 2
				a.state.Tax = defaultTax()
				if a.state.Balance == 186400 {
					a.state.Balance = 220400
				}
				for i := range a.state.Payments {
					if a.state.Payments[i].ID == "tax" {
						a.state.Payments[i].Name = "Аванс УСН за 9 месяцев"
						a.state.Payments[i].Amount = 66000
						a.state.Payments[i].Day = 1
					}
				}
			}
		} else if !errors.Is(err, os.ErrNotExist) {
			return nil, err
		}
	}
	return a, nil
}
func (a *App) persist(s State) error {
	s.ReferenceDate = ""
	if a.file == "" {
		a.state = s
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(a.file), 0700); err != nil {
		return err
	}
	b, err := json.MarshalIndent(s, "", "  ")
	if err != nil {
		return err
	}
	f, err := os.CreateTemp(filepath.Dir(a.file), ".ritm-*")
	if err != nil {
		return err
	}
	tmp := f.Name()
	defer os.Remove(tmp)
	if err = f.Chmod(0600); err == nil {
		_, err = f.Write(b)
	}
	if err == nil {
		err = f.Sync()
	}
	closeErr := f.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	// Windows scanners can briefly hold the destination after an atomic replace.
	for attempt := 0; ; attempt++ {
		err = os.Rename(tmp, a.file)
		if err == nil {
			break
		}
		if runtime.GOOS != "windows" || attempt >= 5 {
			return err
		}
		time.Sleep(time.Duration(1<<attempt) * 10 * time.Millisecond)
	}
	a.state = s
	return nil
}
func (a *App) snapshot() State {
	a.mu.Lock()
	defer a.mu.Unlock()
	s := a.state
	s.ReferenceDate = s.asOf().Format(time.DateOnly)
	s.Expenses = slices.Clone(s.Expenses)
	s.Payments = slices.Clone(s.Payments)
	s.Done = slices.Clone(s.Done)
	s.RevenueDays = slices.Clone(s.RevenueDays)
	if s.Plan != nil {
		plan := *s.Plan
		s.Plan = &plan
	}
	return s
}
func send(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(code)
	json.NewEncoder(w).Encode(v)
}
func fail(w http.ResponseWriter, code int, msg string) {
	send(w, code, map[string]string{"error": msg})
}
func decode(w http.ResponseWriter, r *http.Request, v any) bool {
	r.Body = http.MaxBytesReader(w, r.Body, 65536)
	d := json.NewDecoder(r.Body)
	d.DisallowUnknownFields()
	if err := d.Decode(v); err != nil {
		fail(w, 400, "Некорректные данные запроса")
		return false
	}
	if d.Decode(&struct{}{}) != io.EOF {
		fail(w, 400, "Лишние данные запроса")
		return false
	}
	return true
}
func periodFrom(r *http.Request) int {
	p, _ := strconv.Atoi(r.URL.Query().Get("period"))
	if p != 7 && p != 30 && p != 90 {
		return 30
	}
	return p
}
func (a *App) handler() http.Handler {
	m := http.NewServeMux()
	m.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	})
	m.HandleFunc("GET /api/health", func(w http.ResponseWriter, r *http.Request) {
		c := a.aiConfig()
		ready := c.configured()
		if c.Provider == "chatgpt" {
			ready = a.auth.connected() && c.Model != ""
		}
		send(w, 200, map[string]any{"status": "ok", "date": a.snapshot().ReferenceDate, "aiConfigured": ready, "provider": c.Provider, "storage": "go-file", "bankConnected": a.bank.snapshot().Connected})
	})
	m.HandleFunc("GET /api/state", func(w http.ResponseWriter, r *http.Request) { send(w, 200, a.snapshot()) })
	m.HandleFunc("GET /api/dashboard", func(w http.ResponseWriter, r *http.Request) {
		u, _ := strconv.Atoi(r.URL.Query().Get("uplift"))
		if u != 0 && u != 15 {
			fail(w, 400, "Неизвестный сценарий")
			return
		}
		send(w, 200, dashboard(a.snapshot(), periodFrom(r), u))
	})
	m.HandleFunc("POST /api/expenses", a.addExpense)
	m.HandleFunc("DELETE /api/expenses/{id}", a.deleteExpense)
	m.HandleFunc("POST /api/tax", a.updateTax)
	m.HandleFunc("PUT /api/revenue", a.updateRevenue)
	m.HandleFunc("PUT /api/finance-plan", a.updateCashPlan)
	m.HandleFunc("POST /api/bank/connect", a.connectBank)
	m.HandleFunc("GET /api/bank/status", a.bankStatus)
	m.HandleFunc("POST /api/bank/disconnect", a.disconnectBank)
	m.HandleFunc("POST /api/payments", a.addPayment)
	m.HandleFunc("POST /api/payments/{id}/pay", a.pay)
	m.HandleFunc("PUT /api/payments/{id}", a.updatePayment)
	m.HandleFunc("POST /api/advice/{id}/toggle", a.toggle)
	m.HandleFunc("POST /api/reset", func(w http.ResponseWriter, r *http.Request) {
		a.mu.Lock()
		defer a.mu.Unlock()
		if a.state.Live {
			fail(w, 409, "Сброс доступен только в демонстрационной базе")
			return
		}
		if err := a.persist(initialState()); err != nil {
			fail(w, 500, "Не удалось сохранить данные")
			return
		}
		send(w, 200, a.state)
	})
	m.HandleFunc("POST /api/chat", a.chat)
	m.HandleFunc("POST /api/ai/config", a.configureAI)
	m.HandleFunc("POST /api/chatgpt/start", a.auth.start)
	m.HandleFunc("GET /api/chatgpt/status", a.auth.status)
	m.HandleFunc("GET /api/chatgpt/models", a.auth.models)
	m.HandleFunc("POST /api/chatgpt/select", a.selectChatGPT)
	m.HandleFunc("POST /api/chatgpt/logout", a.auth.logout)
	m.HandleFunc("GET /auth/callback", a.auth.callback)
	m.HandleFunc("GET /api/report.csv", a.report)
	m.HandleFunc("POST /api/import", a.importCSV)
	m.HandleFunc("/api/", func(w http.ResponseWriter, r *http.Request) { fail(w, 404, "API route not found") })
	sub, _ := fs.Sub(assets, "dist")
	static := http.FileServer(http.FS(sub))
	m.Handle("/", static)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "same-origin")
		w.Header().Set("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'")
		w.Header().Set("Cache-Control", "no-store")
		if (r.URL.Path != "/healthz" || r.Method != http.MethodGet && r.Method != http.MethodHead) && !a.authorized(w, r) {
			return
		}
		if strings.HasPrefix(r.URL.Path, "/api/") {
			origin := r.Header.Get("Origin")
			if origin != "" {
				u, err := url.Parse(origin)
				if err != nil || u.Host != r.Host {
					fail(w, 403, "Запрос с другого сайта запрещён")
					return
				}
			}
			if r.Header.Get("Sec-Fetch-Site") == "cross-site" {
				fail(w, 403, "Запрос с другого сайта запрещён")
				return
			}
		}
		m.ServeHTTP(w, r)
	})
}
func (a *App) addExpense(w http.ResponseWriter, r *http.Request) {
	var e Expense
	if !decode(w, r, &e) {
		return
	}
	e.Name = strings.TrimSpace(e.Name)
	a.mu.Lock()
	defer a.mu.Unlock()
	s := a.state
	if err := validateExpense(e, s.asOf()); err != nil {
		fail(w, 400, err.Error())
		return
	}
	var b [12]byte
	rand.Read(b[:])
	e.ID = hex.EncodeToString(b[:])
	s.Expenses = append(append([]Expense{}, s.Expenses...), e)
	if len(s.Expenses) > 10000 {
		fail(w, 400, "Лимит записей достигнут")
		return
	}
	if err := a.persist(s); err != nil {
		fail(w, 500, "Не удалось сохранить расход")
		return
	}
	send(w, 201, e)
}
func (a *App) pay(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	s := a.state
	s.Payments = append([]Payment{}, s.Payments...)
	for i := range s.Payments {
		if s.Payments[i].ID == r.PathValue("id") {
			if s.Payments[i].Paid {
				send(w, 200, s.Payments[i])
				return
			}
			s.Payments[i].Paid = true
			if s.Live {
				s.Payments[i].PaidOn = s.asOf().Format(time.DateOnly)
			}
			if err := a.persist(s); err != nil {
				fail(w, 500, "Не удалось сохранить статус")
				return
			}
			send(w, 200, s.Payments[i])
			return
		}
	}
	fail(w, 404, "Обязательство не найдено")
}
func (a *App) toggle(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if id != "supply" && id != "menu" && id != "reserve" {
		fail(w, 404, "Совет не найден")
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	s := a.state
	s.Done = append([]string{}, s.Done...)
	found := -1
	for i, v := range s.Done {
		if v == id {
			found = i
		}
	}
	if found < 0 {
		s.Done = append(s.Done, id)
	} else {
		s.Done = append(s.Done[:found], s.Done[found+1:]...)
	}
	if err := a.persist(s); err != nil {
		fail(w, 500, "Не удалось сохранить статус")
		return
	}
	send(w, 200, s)
}

type Message struct {
	Role    string `json:"role"`
	Content string `json:"content"`
}

func (a *App) chat(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Message string    `json:"message"`
		History []Message `json:"history"`
		Period  int       `json:"period"`
		Uplift  int       `json:"uplift"`
	}
	if !decode(w, r, &body) {
		return
	}
	if strings.TrimSpace(body.Message) == "" || len([]rune(body.Message)) > 2000 || len(body.History) > 12 {
		fail(w, 400, "Сообщение должно содержать от 1 до 2000 символов")
		return
	}
	for _, m := range body.History {
		if (m.Role != "user" && m.Role != "assistant") || len([]rune(m.Content)) > 6000 {
			fail(w, 400, "Некорректная история диалога")
			return
		}
	}
	if body.Period != 7 && body.Period != 30 && body.Period != 90 {
		body.Period = 30
	}
	if body.Uplift != 15 {
		body.Uplift = 0
	}
	s := a.snapshot()
	d := dashboard(s, body.Period, body.Uplift)
	cfg := a.aiConfig()
	if cfg.Provider == "chatgpt" {
		a.chatGPTReply(w, r, cfg.Model, body.Message, body.History, d, s)
		return
	}
	if !cfg.configured() {
		send(w, 200, map[string]string{"mode": "rules", "answer": localAnswer(body.Message, d, s)})
		return
	}
	select {
	case a.aiSlots <- struct{}{}:
		defer func() { <-a.aiSlots }()
	default:
		fail(w, 429, "Помощник занят. Повторите немного позже.")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 85*time.Second)
	defer cancel()
	messages := []Message{{Role: "system", Content: assistantInstructions(d, s)}}
	messages = append(messages, body.History...)
	messages = append(messages, Message{Role: "user", Content: body.Message})
	payload, _ := json.Marshal(map[string]any{"model": cfg.Model, "messages": messages, "stream": false})
	req, err := http.NewRequestWithContext(ctx, "POST", strings.TrimRight(cfg.BaseURL, "/")+"/chat/completions", bytes.NewReader(payload))
	if err != nil {
		fail(w, 500, "Проверьте AI_BASE_URL")
		return
	}
	if cfg.Provider != "ollama" {
		req.Header.Set("Authorization", "Bearer "+cfg.Key)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := a.client.Do(req)
	if err != nil {
		fail(w, 502, "Модель недоступна. Проверьте подключение и настройки провайдера.")
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		fail(w, 502, fmt.Sprintf("Провайдер вернул HTTP %d. Проверьте ключ, модель и лимиты.", resp.StatusCode))
		return
	}
	var result struct {
		Choices []struct {
			Message Message `json:"message"`
		} `json:"choices"`
	}
	if json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&result) != nil || len(result.Choices) == 0 || strings.TrimSpace(result.Choices[0].Message.Content) == "" {
		fail(w, 502, "Провайдер вернул пустой ответ")
		return
	}
	mode := "ai"
	if cfg.Provider == "ollama" {
		mode = "ollama"
	}
	send(w, 200, map[string]string{"mode": mode, "answer": result.Choices[0].Message.Content})
}
func csvSafe(s string) string {
	trimmed := strings.TrimLeftFunc(s, func(r rune) bool { return unicode.IsSpace(r) || unicode.IsControl(r) || r == '\uFEFF' })
	if len(trimmed) > 0 && strings.ContainsRune("=+-@", rune(trimmed[0])) {
		return "'" + s
	}
	return s
}
func (a *App) report(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/csv; charset=utf-8")
	w.Header().Set("Content-Disposition", "attachment; filename=ritm-report.csv")
	io.WriteString(w, "\ufeff")
	c := csv.NewWriter(w)
	c.Comma = ';'
	c.Write([]string{"date", "name", "category", "amount"})
	s := a.snapshot()
	historyRows := adjustedHistory(s, periodFrom(r))
	for _, h := range historyRows {
		if s.Live && h.Orders == 0 && h.Revenue == 0 {
			continue
		}
		c.Write([]string{h.Date, "Выручка минус возвраты", "Выручка", strconv.FormatInt(h.Revenue-h.Refunds, 10)})
		if h.Expenses != 0 {
			c.Write([]string{h.Date, "Операционные расходы", "Расходы", strconv.FormatInt(-h.Expenses, 10)})
		}
	}
	for _, e := range recordedExpenses(s) {
		if e.Date < historyRows[0].Date || e.Date > s.ReferenceDate {
			continue
		}
		c.Write([]string{e.Date, csvSafe(e.Name), e.Category, strconv.FormatInt(-e.Amount, 10)})
	}
	c.Flush()
}
func (a *App) importCSV(w http.ResponseWriter, r *http.Request) {
	var b struct {
		CSV string `json:"csv"`
	}
	if !decode(w, r, &b) {
		return
	}
	cr := csv.NewReader(strings.NewReader(strings.TrimPrefix(b.CSV, "\ufeff")))
	cr.Comma = ';'
	rows, err := cr.ReadAll()
	if err != nil || len(rows) < 2 || len(rows) > 501 {
		fail(w, 400, "CSV должен содержать заголовок и от 1 до 500 строк")
		return
	}
	if strings.Join(rows[0], ";") != "date;name;category;amount" {
		fail(w, 400, "Заголовок: date;name;category;amount")
		return
	}
	pending := []Expense{}
	a.mu.Lock()
	base := a.state.asOf()
	a.mu.Unlock()
	for _, row := range rows[1:] {
		if len(row) != 4 {
			fail(w, 400, "В строке должно быть 4 поля")
			return
		}
		n, err := strconv.ParseInt(row[3], 10, 64)
		if err != nil || n >= 0 {
			fail(w, 400, "Импорт расходов ожидает отрицательную целую сумму в рублях")
			return
		}
		e := Expense{Name: strings.TrimSpace(row[1]), Category: row[2], Amount: -n, Date: row[0]}
		if validateExpense(e, base) != nil {
			fail(w, 400, "Проверьте даты, суммы и категории импортируемых расходов")
			return
		}
		var id [12]byte
		rand.Read(id[:])
		e.ID = hex.EncodeToString(id[:])
		pending = append(pending, e)
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	s := a.state
	seen := make(map[Expense]struct{}, len(s.Expenses)+len(pending))
	for _, expense := range s.Expenses {
		expense.ID = ""
		seen[expense] = struct{}{}
	}
	for _, e := range pending {
		e.ID = ""
		if _, duplicate := seen[e]; duplicate {
			fail(w, 409, "Найдены дубликаты. Повторный импорт отменён.")
			return
		}
		seen[e] = struct{}{}
	}
	if len(s.Expenses)+len(pending) > 10000 {
		fail(w, 400, "Лимит записей достигнут")
		return
	}
	s.Expenses = append(slices.Clone(s.Expenses), pending...)
	if a.persist(s) != nil {
		fail(w, 500, "Не удалось сохранить импорт")
		return
	}
	send(w, 201, map[string]int{"imported": len(pending)})
}
func localAddress(addr string) bool {
	host, _, err := net.SplitHostPort(addr)
	return err == nil && (host == "localhost" || net.ParseIP(host).IsLoopback())
}

func main() {
	if err := loadEnv(".env"); err != nil {
		log.Fatal(err)
	}
	addr := env("ADDR", "127.0.0.1:8080")
	composeLocal := env("RITM_CONTAINER", "") == "1" && addr == "0.0.0.0:8080" && os.Getenv("PUBLIC_HOST") == ""
	if (!localAddress(addr) && !composeLocal || os.Getenv("PUBLIC_HOST") != "") && len(os.Getenv("APP_PASSWORD")) < 16 {
		log.Fatal("Public binding requires APP_PASSWORD of at least 16 characters; configure HTTPS reverse proxy before exposing the server")
	}
	provider := env("AI_PROVIDER", "api")
	base := env("AI_BASE_URL", "https://api.openai.com/v1")
	if provider == "ollama" {
		base = env("OLLAMA_BASE_URL", "http://127.0.0.1:11434/v1")
	}
	base = strings.TrimRight(strings.TrimSpace(base), "/")
	if provider != "api" && provider != "ollama" || !validProviderURL(base, provider == "ollama") {
		log.Fatal("Invalid AI_PROVIDER or provider URL")
	}
	a, err := newApp(env("DATA_FILE", "data/state.json"), Config{BaseURL: base, Key: os.Getenv("AI_API_KEY"), Model: os.Getenv("AI_MODEL"), Provider: env("AI_PROVIDER", "api")})
	if err != nil {
		log.Fatal(err)
	}
	server := &http.Server{Addr: addr, Handler: a.handler(), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 15 * time.Second, WriteTimeout: 120 * time.Second, IdleTimeout: 60 * time.Second, MaxHeaderBytes: 16 << 10}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	listener, err := net.Listen("tcp", addr)
	if err != nil {
		log.Fatal(err)
	}
	serverErrors := make(chan error, 1)
	go func() { serverErrors <- server.Serve(listener) }()
	log.Printf("Ритм слушает %s", listener.Addr())
	select {
	case err = <-serverErrors:
		if !errors.Is(err, http.ErrServerClosed) {
			log.Fatal(err)
		}
	case <-ctx.Done():
		c, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		if err := server.Shutdown(c); err != nil {
			log.Printf("Остановка сервера: %v", err)
			_ = server.Close()
		}
	}
}
