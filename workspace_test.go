package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"
)

func TestLiveWorkspaceKeepsActualAccounting(t *testing.T) {
	t.Setenv("RITM_WORKSPACE", "live")
	a := testApp(t)
	asOf := a.snapshot().asOf()
	date := asOf.Format(time.DateOnly)
	due := asOf.AddDate(0, 0, 2).Format(time.DateOnly)

	initial := dashboard(a.snapshot(), 30, 0)
	if initial.Revenue != 0 || initial.Expenses != 0 || initial.Forecast[0].Income != 0 {
		t.Fatal("a new workspace contains sample figures")
	}

	for _, step := range []struct {
		method, path, body string
		status             int
	}{
		{http.MethodPut, "/api/finance-plan", `{"balance":20000,"dailyRevenue":2000,"dailyExpenses":1000}`, 200},
		{http.MethodPut, "/api/revenue", fmt.Sprintf(`{"date":%q,"amount":850,"orders":1}`, date), 200},
		{http.MethodPut, "/api/revenue", fmt.Sprintf(`{"date":%q,"amount":1700,"orders":2}`, date), 200},
		{http.MethodPost, "/api/expenses", fmt.Sprintf(`{"date":%q,"name":"Зерно","category":"Закупки","amount":700}`, date), 201},
		{http.MethodPost, "/api/payments", fmt.Sprintf(`{"date":%q,"name":"Аренда","category":"Аренда","amount":12000}`, due), 201},
		{http.MethodPost, "/api/reset", "", 409},
		{http.MethodPost, "/api/tax", `{"income":0}`, 409},
	} {
		w := request(a, step.method, step.path, step.body)
		if w.Code != step.status {
			t.Fatalf("%s %s: got %d: %s", step.method, step.path, w.Code, w.Body)
		}
	}

	saved := a.snapshot()
	got := dashboard(saved, 30, 0)
	if availableBalance(saved) != 21000 || got.Revenue != 1700 || got.Profit != 1000 || got.Forecast[1].Outflow != 13000 {
		t.Fatalf("unexpected model values: balance=%d revenue=%d profit=%d day2=%+v", availableBalance(saved), got.Revenue, got.Profit, got.Forecast[1])
	}
	later := saved
	later.ReferenceDate = asOf.AddDate(0, 0, 100).Format(time.DateOnly)
	if availableBalance(later) != availableBalance(saved) || dashboard(later, 90, 0).Revenue != 0 || forecast(later, 0)[0].Outflow != 13000 {
		t.Fatal("old revenue disappeared from cash or the overdue payment disappeared from the forecast")
	}

	for range 2 {
		w := request(a, http.MethodPost, "/api/payments/"+saved.Payments[0].ID+"/pay", "")
		if w.Code != http.StatusOK {
			t.Fatalf("pay: %d %s", w.Code, w.Body)
		}
	}
	reopened, err := newApp(a.file, Config{})
	if err != nil {
		t.Fatal(err)
	}
	after := reopened.snapshot()
	afterDashboard := dashboard(after, 30, 0)
	if availableBalance(after) != 9000 || afterDashboard.Forecast[13].Balance != got.Forecast[13].Balance || after.Payments[0].Date != due ||
		afterDashboard.Expenses != 12700 || afterDashboard.Profit != -11000 || after.Payments[0].PaidOn != date {
		t.Fatal("persistence changed accounting or the due date")
	}
	receipt := request(reopened, http.MethodGet, "/api/report.csv", "")
	if receipt.Code != http.StatusOK || strings.Count(receipt.Body.String(), date) != 3 {
		t.Fatalf("live export contains unexpected rows: %s", receipt.Body)
	}

	t.Setenv("RITM_WORKSPACE", "demo")
	if _, err := newApp(a.file, Config{}); err == nil {
		t.Fatal("demo process opened a live database")
	}
}

func TestHealthProbeWithOwnerPassword(t *testing.T) {
	t.Setenv("APP_PASSWORD", "test-password-only-for-test")
	a := testApp(t)
	w := request(a, http.MethodGet, "/healthz", "")
	if w.Code != http.StatusNoContent || w.Body.Len() != 0 {
		t.Fatalf("health probe returned %d and %d bytes", w.Code, w.Body.Len())
	}
	if got := request(a, http.MethodGet, "/api/state", "").Code; got != http.StatusUnauthorized {
		t.Fatalf("workspace status %d", got)
	}
}

func TestOllamaUsesConfiguredEndpointWithoutAPIKey(t *testing.T) {
	t.Setenv("OLLAMA_BASE_URL", "http://ollama:11434/v1")
	a := testApp(t)
	requests := 0
	a.client.Transport = transportFunc(func(r *http.Request) (*http.Response, error) {
		requests++
		if r.URL.String() != "http://ollama:11434/v1/chat/completions" || r.Header.Get("Authorization") != "" {
			t.Fatalf("unexpected destination %s or authorization configured", r.URL)
		}
		return responseJSON(map[string]any{"choices": []map[string]Message{{"message": {Content: "Готово"}}}}), nil
	})
	for _, step := range []struct{ path, body string }{
		{"/api/ai/config", `{"provider":"ollama","baseURL":"https://example.org","key":"unused-key","model":"small-model"}`},
		{"/api/chat", `{"message":"Покажи прогноз"}`},
	} {
		w := request(a, http.MethodPost, step.path, step.body)
		if w.Code != http.StatusOK {
			t.Fatalf("%s: %d %s", step.path, w.Code, w.Body)
		}
	}
	var health struct{ AIConfigured bool }
	w := request(a, http.MethodGet, "/api/health", "")
	if err := json.Unmarshal(w.Body.Bytes(), &health); err != nil || !health.AIConfigured || requests != 2 {
		t.Fatalf("health: %s after %d requests", w.Body, requests)
	}
}
