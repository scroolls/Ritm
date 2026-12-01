package main

import (
	"crypto/rand"
	"math"
	"net/http"
	"slices"
	"strings"
	"time"
)

// RevenueDay replaces the day's net revenue, rather than adding it twice.
type RevenueDay struct {
	Date   string `json:"date"`
	Amount int64  `json:"amount"`
	Orders int64  `json:"orders"`
}
type CashPlan struct {
	DailyRevenue  int64 `json:"dailyRevenue"`
	DailyExpenses int64 `json:"dailyExpenses"`
}

func adjustedHistory(s State, period int) []Day {
	rows := history(period)
	if s.Live {
		base := s.asOf()
		for i := range rows {
			rows[i] = Day{Date: base.AddDate(0, 0, i-period+1).Format(time.DateOnly)}
		}
	}
	revenue := make(map[string]RevenueDay, len(s.RevenueDays))
	for _, day := range s.RevenueDays {
		revenue[day.Date] = day
	}
	for i := range rows {
		if v, ok := revenue[rows[i].Date]; ok {
			rows[i].Revenue, rows[i].Refunds, rows[i].Orders = v.Amount, 0, v.Orders
		}
	}
	return rows
}
func revenueAdjustment(s State) int64 {
	var delta int64
	if s.Live {
		for _, day := range s.RevenueDays {
			delta += day.Amount
		}
		return delta
	}
	for _, h := range history(90) {
		for _, v := range s.RevenueDays {
			if v.Date == h.Date {
				delta += v.Amount - (h.Revenue - h.Refunds)
			}
		}
	}
	return delta
}
func availableBalance(s State) int64 {
	n := s.Balance + revenueAdjustment(s)
	for _, e := range s.Expenses {
		n -= e.Amount
	}
	for _, p := range s.Payments {
		if p.Paid {
			n -= p.Amount
		}
	}
	return n
}
func healthScores(minBalance, closingBalance int64, margin float64, dailyExpenses int64) (float64, float64, float64) {
	// Smooth liquidity scoring has no flat zero-reserve band. Both downside and recovery matter.
	reserve := float64(minBalance)*0.7 + float64(closingBalance)*0.3
	liquidity := 35 + 35*reserve/(math.Abs(reserve)+float64(max(1, dailyExpenses)*3))
	profitability := math.Max(0, math.Min(30, margin))
	round := func(v float64) float64 { return math.Round(v*10) / 10 }
	return round(liquidity + profitability), round(liquidity), round(profitability)
}
func (a *App) updateRevenue(w http.ResponseWriter, r *http.Request) {
	var v RevenueDay
	if !decode(w, r, &v) {
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	s := a.state
	date, err := time.Parse(time.DateOnly, v.Date)
	base := s.asOf()
	if err != nil || date.After(base) || date.Before(base.AddDate(0, 0, -89)) || v.Amount < 0 || v.Amount > 100000000 || v.Orders < 0 || v.Orders > 1000000 || (v.Amount > 0 && v.Orders == 0) || (v.Amount == 0 && v.Orders != 0) {
		fail(w, 400, "Проверьте дату, выручку и число покупок. При нулевой выручке укажите ноль покупок.")
		return
	}
	s.RevenueDays = append([]RevenueDay{}, s.RevenueDays...)
	found := false
	for i, day := range s.RevenueDays {
		if day.Date == v.Date {
			s.RevenueDays[i] = v
			found = true
			break
		}
	}
	if !found {
		s.RevenueDays = append(s.RevenueDays, v)
	}
	if a.persist(s) != nil {
		fail(w, 500, "Не удалось сохранить выручку")
		return
	}
	send(w, 200, dashboard(s, 30, 0))
}
func (a *App) updateCashPlan(w http.ResponseWriter, r *http.Request) {
	var v struct {
		Balance       *int64 `json:"balance"`
		DailyRevenue  *int64 `json:"dailyRevenue"`
		DailyExpenses *int64 `json:"dailyExpenses"`
	}
	if !decode(w, r, &v) {
		return
	}
	if v.Balance == nil || v.DailyRevenue == nil || v.DailyExpenses == nil {
		fail(w, 400, "Заполните остаток, поступления и расходы.")
		return
	}
	if *v.Balance < -100000000 || *v.Balance > 100000000 || *v.DailyRevenue < 0 || *v.DailyRevenue > 100000000 || *v.DailyExpenses < 0 || *v.DailyExpenses > 100000000 {
		fail(w, 400, "Укажите целые суммы в пределах 100 млн ₽.")
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	s := a.state
	// A user enters the current balance. Back out already recorded adjustments.
	s.Balance += *v.Balance - availableBalance(s)
	s.Plan = &CashPlan{DailyRevenue: *v.DailyRevenue, DailyExpenses: *v.DailyExpenses}
	if a.persist(s) != nil {
		fail(w, 500, "Не удалось сохранить финансовый план")
		return
	}
	send(w, 200, dashboard(s, 30, 0))
}

func paymentInRange(date string, base time.Time) bool {
	due, err := time.Parse(time.DateOnly, date)
	return err == nil && !due.Before(base) && !due.After(base.AddDate(0, 0, 90))
}

func (a *App) addPayment(w http.ResponseWriter, r *http.Request) {
	var payment struct {
		Name     string `json:"name"`
		Category string `json:"category"`
		Amount   int64  `json:"amount"`
		Date     string `json:"date"`
	}
	if !decode(w, r, &payment) {
		return
	}
	payment.Name = strings.TrimSpace(payment.Name)
	if err := validateOperation(payment.Name, payment.Category, payment.Amount); err != nil {
		fail(w, 400, err.Error())
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	s := a.state
	if !paymentInRange(payment.Date, s.asOf()) {
		fail(w, 400, "Укажите дату в пределах следующих 90 дней")
		return
	}
	if len(s.Payments) >= 10000 {
		fail(w, 400, "Лимит записей достигнут")
		return
	}
	p := Payment{ID: rand.Text(), Name: payment.Name, Category: payment.Category, Amount: payment.Amount, Date: payment.Date}
	s.Payments = append(slices.Clone(s.Payments), p)
	if err := a.persist(s); err != nil {
		fail(w, 500, "Не удалось сохранить платёж")
		return
	}
	send(w, 201, p)
}

func (a *App) updatePayment(w http.ResponseWriter, r *http.Request) {
	var v struct {
		Amount int64  `json:"amount"`
		Day    int    `json:"day"`
		Date   string `json:"date"`
	}
	if !decode(w, r, &v) {
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	s := a.state
	validDate := v.Day == 0 && paymentInRange(v.Date, s.asOf())
	if !s.Live && v.Date == "" {
		validDate = v.Day >= 1 && v.Day <= 90
	}
	if v.Amount <= 0 || v.Amount > 100000000 || !validDate {
		fail(w, 400, "Укажите положительную сумму и дату в пределах следующих 90 дней.")
		return
	}
	s.Payments = append([]Payment{}, s.Payments...)
	for i, p := range s.Payments {
		if p.ID != r.PathValue("id") {
			continue
		}
		if p.Paid {
			fail(w, 409, "Оплаченный платёж нельзя изменить.")
			return
		}
		if p.ID == "tax" {
			fail(w, 409, "Измените налог через налоговый расчёт.")
			return
		}
		s.Payments[i].Amount = v.Amount
		s.Payments[i].Day = v.Day
		s.Payments[i].Date = v.Date
		if !s.Live && v.Date != "" {
			due, _ := time.Parse(time.DateOnly, v.Date)
			s.Payments[i].Day = int(due.Sub(s.asOf()).Hours() / 24)
		}
		if a.persist(s) != nil {
			fail(w, 500, "Не удалось сохранить платёж")
			return
		}
		send(w, 200, dashboard(s, 30, 0))
		return
	}
	fail(w, 404, "Платёж не найден")
}
