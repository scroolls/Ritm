'use strict';
const M=window.RitmModel,$=s=>document.querySelector(s), money=n=>new Intl.NumberFormat('ru-RU',{maximumFractionDigits:0}).format(n)+' ₽', short=n=>new Intl.NumberFormat('ru-RU',{maximumFractionDigits:1,notation:'compact'}).format(n)+' ₽',esc=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])),icon=n=>`<svg class="icon" aria-hidden="true"><use href="#i-${n}"/></svg>`;
const date=s=>new Date(s+'T12:00:00Z').toLocaleDateString('ru-RU',{day:'numeric',month:'short',timeZone:'UTC'}).replace('.','');
let aiProvider='';
let state=M.initial(),period=30,uplift=0,page='pulse',online=false,ready=false,aiConfigured=false,busy=false,chatMessages=[],operationFilter='',toastTimer;
const referenceDate=()=>M.referenceDate(state);
const dayOffset=days=>M.addDay(days,referenceDate());
function previousYear(){
  const day=new Date(referenceDate()+'T12:00:00Z');
  day.setUTCFullYear(day.getUTCFullYear()-1);
  return day.toISOString().slice(0,10);
}
const categories=['Закупки','Команда','Аренда','Налоги','Маркетинг','Прочее'];
function notify(s){$('#toast').textContent=s;$('#toast').classList.add('show');clearTimeout(toastTimer);toastTimer=setTimeout(()=>$('#toast').classList.remove('show'),4000)}
async function api(path,options={}){const r=await fetch(path,{...options,headers:{'Content-Type':'application/json',...options.headers},signal:AbortSignal.timeout(path.includes('chat')||path.includes('config')?110000:20000)});let data;try{data=await r.json()}catch{throw Error('Сервер вернул неожиданный ответ')};if(!r.ok)throw Error(data.error||'Не удалось выполнить действие');return data}
const post=(path,body={})=>api(path,{method:'POST',body:JSON.stringify(body)});
function saveLocal(){try{localStorage.setItem('ritm-state-v1',JSON.stringify(state))}catch{notify('Изменения доступны до закрытия страницы: хранилище браузера недоступно')}}
async function sync(){if(online)state=await api('/api/state');else saveLocal()}
function available(){return M.available(state)}
const scoreText=n=>new Intl.NumberFormat('ru-RU',{maximumFractionDigits:1}).format(n);
function head(title, desc, action='report'){
  const actions={
    report:'<button class="btn secondary" data-action="export">Скачать отчёт</button>',
    expense:'<button class="btn primary" data-action="expense">Добавить расход</button>'
  };
  return `<header class="heading"><div><h1>${title}</h1><p>${desc}</p></div>
    ${actions[action]? `<div class="heading-actions">${actions[action]}</div>` : ''}</header>`;
}
function periodTabs(){return `<div class="period-tabs" aria-label="Период аналитики">${[7,30,90].map(n=>`<button data-period="${n}" aria-pressed="${period===n}">${n} дней</button>`).join('')}</div>`}
function kpis(d){
  return `<dl class="kpi-grid" aria-label="Показатели за ${period} дней">
    <div><dt>Выручка</dt><dd class="kpi-value">${money(d.revenue)}</dd><dd class="kpi-bottom">За вычетом возвратов</dd></div>
    <div><dt>Операционная прибыль</dt><dd class="kpi-value">${money(d.profit)}</dd><dd class="kpi-bottom">Маржа ${scoreText(d.margin)}% до налогов</dd></div>
    <div><dt>Средний чек</dt><dd class="kpi-value">${money(d.average)}</dd><dd class="kpi-bottom">Число покупок: ${d.orders.toLocaleString('ru-RU')}</dd></div>
    <div><dt>Расходы</dt><dd class="kpi-value">${money(d.expenses)}</dd><dd class="kpi-bottom">Включая внесённые операции</dd></div>
  </dl>`;
}
function chartScale(values){
  const low=Math.min(0,...values),high=Math.max(1,...values);
  const raw=(high-low)/4;
  const unit=10**Math.floor(Math.log10(raw));
  const step=Math.max(1,unit*[1,2,5,10].find(n=>n*unit>=raw));
  return {low:Math.floor(low/step)*step,high:Math.ceil(high/step)*step,step};
}

function chartGrid(axis, left, right, y, showZero=false){
  const labels=new Intl.NumberFormat('ru-RU',{notation:'compact',maximumFractionDigits:1});
  const rows=[];
  for(let value=axis.low;value<=axis.high;value+=axis.step){
    const position = y(value);
    if(showZero && value === 0){
      rows.push(`<line x1="${left}" x2="${right}" y1="${position}" y2="${position}"
        stroke="var(--muted)" stroke-dasharray="4 4" opacity=".55"/>`);
    }
    rows.push(`<text x="${left-8}" y="${position+3}" text-anchor="end">${labels.format(value)}</text>`);
  }
  return rows.join('');
}

function forecastSVG(d){
  const values=[available(),...d.forecast.map(p=>p.balance)];
  const width=narrowCharts.matches?400:740,height=255,left=58,right=width-15,top=28,bottom=height-32;
  const axis=chartScale(values);
  const x=i=>left+i*(right-left)/14;
  const y=value=>top+6+(axis.high-value)*(bottom-top-12)/(axis.high-axis.low);
  const path=values.map((v,i)=>`${i?'L':'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
  const gapIndex=values.findIndex(v=>v<0);
  const label=i=>i?date(d.forecast[i-1].date):'Сегодня';
  return `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="Прогноз остатка на 14 дней. ${d.gap?'Максимальная нехватка '+money(d.gap):'Отрицательного остатка нет'}">
    ${chartGrid(axis,left,right,y,true)}
    <path d="${path}" fill="none" stroke="var(--accent)" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"/>
    ${values.map((v,i)=>`<circle cx="${x(i)}" cy="${y(v)}" r="${i===0||i===14?4:2.5}" fill="var(--background)" stroke="var(--accent)" stroke-width="1.6">
      <title>${label(i)}: ${money(v)}</title></circle>`).join('')}
    ${gapIndex>=0?`<line x1="${x(gapIndex)}" y1="${top}" x2="${x(gapIndex)}" y2="${bottom}" stroke="var(--accent)" stroke-dasharray="3 4" opacity=".4"/>
      <text x="${Math.min(width-155,x(gapIndex)+8)}" y="18" text-anchor="start" class="risk-marker">Риск кассового разрыва</text>`:''}
    ${[0,3,7,10,14].map(i=>`<text x="${x(i)}" y="${height-8}" text-anchor="${i===14?'end':i===0?'start':'middle'}">${label(i)}</text>`).join('')}
    </svg>`;
}
function paymentRows(upcomingOnly=false){
  const rows=state.payments
    .filter(p=>!upcomingOnly||!p.paid)
    .map(p=>({...p,due:M.paymentDate(p,state)}))
    .sort((a,b)=>Number(a.paid)-Number(b.paid)||a.due.localeCompare(b.due));
  return (upcomingOnly?rows.slice(0,4):rows).map(p=>{
    const [day,month]=date(p.due).split(' ');
    const overdue=!p.paid&&p.due<referenceDate();
    return `<div class="payment-row"><div class="payment-date"><strong>${day}</strong><small>${month}</small></div>
      <div class="payment-info"><strong>${esc(p.name)}</strong><small>${esc(p.category)}${overdue?' · Просрочено':''}
      ${p.paid?'':` · <button class="payment-edit" data-finance="payment" data-id="${esc(p.id)}" aria-label="Изменить ${esc(p.name)}">Изменить</button>`}</small></div>
      <div class="payment-amount">${money(p.amount)}</div>${p.paid?'<span class="payment-status">Учтено</span>':
      `<button class="text-btn" data-pay="${esc(p.id)}">Учесть оплату</button>`}</div>`;
  }).join('');
}
const advices=[{id:'supply',icon:'wallet',title:'Согласовать график закупок',body:'Обсудите разбивку поставки с поставщиком. Сначала проверьте остатки.',label:'Денежный поток'},{id:'menu',icon:'coffee',title:'Проверить экономику комбо',body:'Рассчитайте маржу кофе с десертом до запуска предложения.',label:'Средний чек'},{id:'reserve',icon:'calendar',title:'Проверить аванс УСН',body:'Проверьте доход за 9 месяцев, вычеты и предыдущие авансы.',label:'Обязательства'}];
function adviceRows(){return advices.map(a=>`<article class="advice-row"><div class="advice-body"><strong>${a.title}</strong><p>${a.body}</p></div><button class="check-btn" aria-label="${state.done.includes(a.id)?'Вернуть в план':'Отметить выполненным'}: ${a.title}" data-advice="${a.id}" aria-pressed="${state.done.includes(a.id)}">${icon('check')}</button></article>`).join('')}
function pulse(d){
  const risk = !d.gap?'Отрицательного остатка по прогнозу нет.':d.gapDate===referenceDate()?'Остаток уже ниже нуля.':'Первый день с нехваткой денег: '+date(d.gapDate)+'.';
  return head('Обзор финансов','Остаток и платежи на '+date(referenceDate())+'.')+financeToolbar()+`
    <div class="hero-grid">
      <section class="health-card">
        <div class="health-label">Индекс здоровья <button class="text-btn" data-action="score" aria-label="Как рассчитывается индекс">Расчёт</button></div>
        <div class="score">${scoreText(d.score)}<small> / 100</small></div>
        <p class="sub-note">${d.gap?'Есть риск нехватки денег':d.score>=70?'Денег хватает по плану':'Проверьте запас денег и маржу'}</p>
      </section>
      <section class="balance-card">
        <div class="label">Текущий остаток</div>
        <div class="big-money">${money(available())}</div>
        <button class="text-btn" data-finance="plan">Изменить остаток</button>
      </section>
      <section class="risk-card">
        <div class="risk-kicker">Риск на 14 дней</div>
        <div class="risk-title">${d.gap?money(d.gap):'Обязательства под контролем'}</div>
        <p class="sub-note">${risk}</p>
      </section>
    </div>
    <section class="section-block" aria-labelledby="forecast-title">
      <div class="card-heading">
        <div><h2 id="forecast-title">Прогноз остатка</h2><p>Следующие 14 дней</p></div>
        <button class="text-btn" data-finance="plan">Настроить прогноз</button>
      </div>
      <div class="chart-legend"><span class="legend-line">Остаток</span><span class="legend-line zero">Нулевой остаток</span></div>
      <div class="chart-container" id="forecast-chart">${forecastSVG(d)}</div>
      <div class="scenario">
        <div class="segmented" aria-label="Сценарий прогноза"><button data-uplift="0" aria-pressed="${uplift===0}">Базовый</button>
          <button data-uplift="15" aria-pressed="${uplift===15}">Выручка +15%</button></div>
        <button class="text-btn" data-ask="Помоги составить план, чтобы избежать кассового разрыва">Обсудить прогноз</button>
      </div>
    </section>
    <section class="section-block" aria-labelledby="month-title">
      <div class="section-title"><h2 id="month-title">Показатели за ${period} дней</h2><button class="text-btn" data-go="analytics">К аналитике</button></div>
      ${kpis(d)}
    </section>
    <div class="lower-grid">
      <section class="section-block"><div class="section-title"><h2>Ближайшие платежи</h2><button class="text-btn" data-go="payments">Все платежи</button></div>${paymentRows(true)||'<p class="empty">Ожидаемых платежей нет.</p>'}</section>
      ${state.live?'':`<section class="section-block"><div class="section-title"><h2>Задачи</h2><span class="small-caption">${state.done.length} из ${advices.length} выполнено</span></div>${adviceRows()}</section>`}
    </div>`;
}
function barsSVG(d){
  if(!d.orders)return '<p class="empty">Выручка за этот период пока не внесена.</p>';
  const width=narrowCharts.matches?400:900,height=250,left=58,right=width-12,bottom=height-30;
  const values=d.history.map(h=>h.revenue-h.refunds),axis=chartScale(values);
  const y=value=>bottom-(value-axis.low)/ (axis.high-axis.low)*(bottom-20);
  const step=(right-left)/values.length;
  const indexes=[0,Math.floor(values.length/3),Math.floor(values.length*2/3),values.length-1];
  return `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="Выручка по дням за ${period} дней">
    ${chartGrid(axis,left,right,y)}
    ${values.map((v,i)=>`<rect x="${left+i*step+step*.16}" y="${Math.min(y(v),y(0))}" width="${step*.68}" height="${Math.abs(y(v)-y(0))}" fill="var(--accent)">
      <title>${date(d.history[i].date)} · ${money(v)}</title></rect>`).join('')}
    ${indexes.map((i,n)=>`<text x="${n===3?right:left+i*step}" y="${height-7}" text-anchor="${n===3?'end':n===0?'start':'middle'}">${date(d.history[i].date)}</text>`).join('')}
    </svg>`;
}

function avgSVG(d){
  if(!d.orders)return '<p class="empty">За этот период пока нет покупок.</p>';
  const width=narrowCharts.matches?400:680,height=210,left=58,right=width-12,bottom=height-30;
  const values=d.history.map(h=>h.orders?(h.revenue-h.refunds)/h.orders:null);
  const axis=chartScale(values);
  const x=i=>left+i*(right-left)/(values.length-1);
  const y=value=>bottom-(value-axis.low)/(axis.high-axis.low)*(bottom-20);
  const path=values.map((value,i)=>value===null?'':`${values[i-1]==null?'M':'L'}${x(i)},${y(value)}`).join(' ');
  return `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="Средний чек по дням">
    ${chartGrid(axis,left,right,y)}
    <path d="${path}" stroke="var(--accent)" fill="none" stroke-width="2.5" stroke-linecap="round"/>
    ${values.map((value,i)=>value===null?'':`<circle cx="${x(i)}" cy="${y(value)}" r="2" fill="var(--accent)"><title>${date(d.history[i].date)} · ${money(value)}</title></circle>`).join('')}
    <text x="${left}" y="${height-7}">${date(d.history[0].date)}</text><text x="${right}" y="${height-7}" text-anchor="end">${date(referenceDate())}</text>
    </svg>`;
}
function categoryTotals(d){
  const start=d.history[0].date;
  const totals=new Map();
  for(const expense of M.expenseRecords(state)){
    if(expense.date>=start&&expense.date<=referenceDate()&&(!state.live||expense.category!=='Налоги')){
      totals.set(expense.category,(totals.get(expense.category)||0)+expense.amount);
    }
  }
  return [...totals].sort((a,b)=>b[1]-a[1]);
}
function analytics(d){
  const cats=categoryTotals(d);
  const namedExpenses=cats.reduce((total,[,amount])=>total+amount,0);
  return head('Аналитика','Выручка, расходы и средний чек.')+`
    <div class="toolbar">${periodTabs()}<button class="text-btn" data-action="table">Данные по дням</button></div>
    ${kpis(d)}
    <div class="analytics-grid">
      <section class="section-block wide"><div class="card-heading"><div><h2>Выручка по дням</h2><p>${date(d.history[0].date)} – ${date(referenceDate())}, после возвратов</p></div></div>
        <div class="chart-container" id="revenue-chart">${barsSVG(d)}</div></section>
      <section class="section-block"><div class="card-heading"><h2>Средний чек</h2></div><div class="chart-container" id="average-chart">${avgSVG(d)}</div></section>
      <section class="section-block"><h2>Расходы по категориям</h2><p class="small-caption">${state.live?'Операционные расходы за выбранный период':'Операции из журнала за выбранный период'}</p>
        ${cats.length?`<ul class="category-list">${cats.map(([label,value])=>`<li><span>${esc(label)}</span><strong>${money(value)}</strong>
          <span aria-hidden="true" class="category-bar" style="--share:${value/namedExpenses*100}%"></span></li>`).join('')}</ul>`:'<p class="empty">Операций за этот период пока нет.</p>'}</section>
    </div>
    <p class="small-caption">Возвраты за период: ${money(d.refunds)}.</p>`;
}
function expensesTable(){
  const filter=operationFilter.toLowerCase();
  const rows=M.expenseRecords(state)
    .filter(e=>(e.name+' '+e.category).toLowerCase().includes(filter))
    .sort((a,b)=>b.date.localeCompare(a.date));
  if(!rows.length)return `<div class="empty">${filter?'Ничего не найдено':'Расходов пока нет.'}</div>`;
  return `<div class="table-scroll"><table class="data-table"><thead><tr><th>Операция</th><th>Категория</th>
    <th>Дата</th><th class="amount">Сумма</th><th aria-label="Действия"></th></tr></thead>
    <tbody>${rows.map(e=>`<tr><td>${esc(e.name)}</td><td>${esc(e.category)}</td><td>${date(e.date)}</td><td class="amount">−${money(e.amount)}</td>
      <td>${e.paid?'<span class="payment-status">Календарь</span>':`<button class="text-btn" data-business="delete-expense"
      data-id="${esc(e.id)}" aria-label="Удалить расход ${esc(e.name)}">Удалить</button>`}</td></tr>`).join('')}
    </tbody></table></div>`;
}
function payments(){
  return head('Расходы и платежи','Календарь обязательств и журнал операций.','expense')+`
    <section class="section-block"><div class="section-title"><h2>Календарь обязательств</h2>${online?'<button class="text-btn" data-finance="add-payment">Добавить платёж</button>':''}</div>
      ${paymentRows()||'<p class="empty">Запланированных платежей пока нет.</p>'}
      <p class="small-caption">Отмечайте оплаты, которые уже прошли.</p>
    </section>
    ${bankPanel()}${state.live?'':taxPanel()}
    <section class="section-block"><div class="section-title"><h2>Журнал расходов</h2><button class="text-btn" data-action="import">Импорт CSV</button></div>
      <div class="toolbar"><label class="search-wrap">${icon('search')}<input id="expense-search" type="search" placeholder="Расход или категория" aria-label="Поиск расходов" value="${esc(operationFilter)}"></label>
        <button class="btn secondary" data-action="export">Отчёт CSV</button></div>
      <div id="expense-table">${expensesTable()}</div>
    </section>`;
}
function messageHTML(message){
  const modes={chatgpt:'Ответ ChatGPT',ollama:'Ответ Ollama',ai:'Ответ подключённой модели',error:'Ошибка подключения',rules:'Разбор по правилам'};
  return `<div class="message ${message.role==='user'?'user':''}"><div>
    <div class="message-content">${esc(message.content)}</div>
    ${message.role==='assistant'?`<div class="message-mode">${modes[message.mode]||modes.rules}</div>`:''}
  </div></div>`;
}
function assistant(){
  const questions = [
    'Как избежать кассового разрыва?',
    'Какие расходы влияют на прибыль?',
    'Как учитывать налоги и сроки?',
    'Составь план действий на неделю',
  ];
  const status = aiConfigured ? providerName() : 'Разбор по правилам';
  const messages = chatMessages.length
    ? chatMessages.map(messageHTML).join('')
    : '<p class="empty">Задайте вопрос о выручке, расходах или платежах.</p>';
  const disabled = busy ? 'disabled' : '';
  return head('Финансовый помощник','','none')+`
    <div class="chat-layout">
      <section class="chat-card" aria-label="Чат">
        <div class="chat-top">
          <span>${status}</span>
          <button class="btn secondary" data-action="ai-settings">Настройки модели</button>
        </div>
        <div class="messages" id="messages" aria-live="polite" aria-label="Переписка с помощником">${messages}</div>
        <form class="chat-form" id="chat-form">
          <textarea id="chat-input" rows="2" maxlength="2000" placeholder="Ваш вопрос" aria-label="Ваш вопрос" required></textarea>
          <button class="btn primary send-btn" type="submit" aria-label="Отправить сообщение" ${disabled}>Отправить</button>
        </form>
      </section>
      <aside class="chat-side">
        <section class="section-block">
          <h2>Частые вопросы</h2>
          <div class="prompt-list">
            ${questions.map(question => `
              <button class="prompt-btn" data-ask="${esc(question)}" ${disabled}>
                <span>${esc(question)}</span>
                <svg class="icon" aria-hidden="true"><use href="#i-arrow"/></svg>
              </button>`).join('')}
          </div>
        </section>
        <section class="section-block"><h2>Финансовая сводка</h2>
          <div class="context-row"><span>Текущий остаток</span><strong>${money(available())}</strong></div>
          <div class="context-row"><span>Обязательства</span><strong>${state.payments.filter(p=>!p.paid).length}</strong></div>
          <div class="context-row"><span>Прогноз</span><strong>14 дней</strong></div></section>
      </aside>
    </div>`;
}
function about(){
  return head('Финансы кофейни','Учёт выручки, расходов и платежей.','none')+`
    <div class="about-layout">
      <section class="section-block"><h2>Учёт</h2><p>Записывайте выручку и расходы вручную или импортируйте расходы из CSV.</p>
        <button class="btn primary" data-finance="revenue">Внести выручку</button></section>
      <section class="section-block"><h2>Планирование</h2><p>Настройте поступления и расходы. Прогноз показывает остаток на следующие 14 дней.</p>
        <button class="btn secondary" data-finance="plan">Финансовый план</button></section>
      <section class="section-block"><h2>Подключения</h2><p>Выписка доступна через Alfa API. Помощник поддерживает ChatGPT, Ollama и совместимые API.</p>
        <button class="btn secondary" data-business="bank">Подключить счёт</button></section>
      ${state.live?'':`<section class="section-block"><h2>Данные примера</h2><p>Восстановите исходные данные кофейни Рядом.</p>
        <button class="btn secondary" data-action="reset">Восстановить исходные данные</button></section>`}
    </div>`;
}

function render(){
  if(!ready)return;
  const d=M.dashboard(state,period,uplift);
  const content={pulse:()=>pulse(d),analytics:()=>analytics(d),payments,assistant,about};
  $('#page-content').innerHTML=`<div class="page-enter">${(content[page]||content.pulse)()}</div>`;
  document.querySelectorAll('.nav a').forEach(a=>{
    if(a.dataset.page===page)a.setAttribute('aria-current','page');
    else a.removeAttribute('aria-current');
  });
  document.title=({pulse:'Обзор финансов',analytics:'Аналитика',payments:'Расходы и платежи',assistant:'Финансовый помощник',about:'О сервисе'}[page])+' - Ритм';
  $('#workspace-title').textContent=state.live?'Рабочий учёт':'Кофейня Рядом';
  $('#runtime-mode').dataset.runtime=online?'go':'browser';
  $('#runtime-mode').textContent=online?'Изменения сохраняются на сервере':'Изменения сохраняются в браузере';
  if(page==='assistant')scrollChat();
}
function navigate(p){if(!['pulse','analytics','payments','assistant','about'].includes(p))p='pulse';if(page===p){render();return}location.hash=p}

const narrowCharts=matchMedia('(max-width: 540px)');
narrowCharts.addEventListener('change',()=>{
  const dashboard=M.dashboard(state,period,uplift);
  for(const [id, draw] of [['forecast-chart',forecastSVG],['revenue-chart',barsSVG],['average-chart',avgSVG]]){
    const chart=document.getElementById(id);
    if(chart)chart.innerHTML=draw(dashboard);
  }
});
function scrollChat(){const m=$('#messages');if(m)m.scrollTop=m.scrollHeight}
function modal(title,html){
  const dialog=$('#modal');
  $('#modal-title').textContent=title;
  $('#modal-body').innerHTML=html;
  if(!dialog.open)dialog.showModal();
  ($('#modal-body input:not([type="hidden"]), #modal-body select, #modal-body button')||$('#close-modal')).focus();
}
function closeModal(){$('#modal').close()}
function payModal(id){
  const payment=state.payments.find(p=>p.id===id);
  if(!payment||payment.paid)return;
  modal('Учесть оплату',`
    <p>Отметить платёж <b>${esc(payment.name)}</b> на сумму <b>${money(payment.amount)}</b> как оплаченный?</p>
    <p>Остаток уменьшится, а платёж исчезнет из прогноза. Ритм не отправляет деньги.</p>
    ${state.live?`<p>Расход попадёт в журнал за ${date(referenceDate())}. Если операция уже внесена вручную, удалите её из журнала.</p>`:''}
    <div class="modal-actions"><button class="btn soft" data-action="close">Отмена</button>
      <button class="btn primary" data-action="confirm-pay" data-id="${esc(payment.id)}">Учесть в учёте</button></div>`);
}
function expenseModal(){modal('Добавить расход',`<p>Расход уменьшит расчётный баланс и обновит прогноз. Учитывайте уже совершённую операцию.</p><form id="expense-form"><div class="field"><label for="expense-name">За что заплатили</label><input id="expense-name" name="name" maxlength="100" placeholder="Например, упаковка для кофе" required></div><div class="field-row"><div class="field"><label for="expense-amount">Сумма, ₽</label><input id="expense-amount" name="amount" type="number" min="1" max="100000000" step="1" placeholder="5000" required></div><div class="field"><label for="expense-category">Категория</label><select id="expense-category" name="category">${categories.map(s=>`<option>${s}</option>`).join('')}</select></div></div><div class="field"><label for="expense-date">Дата операции</label><input id="expense-date" name="date" type="date" value="${referenceDate()}" min="${previousYear()}" max="${referenceDate()}" required></div><div class="field-error" id="expense-error" role="alert"></div><div class="modal-actions"><button type="button" class="btn soft" data-action="close">Отмена</button><button type="submit" class="btn primary">Добавить расход</button></div></form>`)}
function bankModal(){modal('Подключить данные бизнеса',`<p>Подключите банковскую выписку или загрузите расходы. Подключение к реальному банку требует отдельного доступа к API.</p><div class="connect-option"><span class="ai-badge">${icon('wallet')}</span><div><strong>Данные кофейни</strong><p>Текущие расходы и финансовый план</p></div><button class="btn soft" data-action="demo-bank">Выбрать</button></div><div class="connect-option"><span class="ai-badge">${icon('down')}</span><div><strong>Импорт расходов CSV</strong><p>Добавление расходов из файла</p></div><button class="btn soft" data-action="import">Загрузить</button></div><div class="connect-option"><span class="ai-badge">${icon('link')}</span><div><strong>Альфа-Банк API</strong><p>Чтение выписки по ключу или токену</p></div><button class="btn soft" data-action="bank-api">Подключить</button></div><p class="inline-note">Ритм не запрашивает логин, пароль или код из СМС банка.</p>`)}
function settingsModal(){connectionSettings()}
function importModal(){if(!online){modal('Импорт в полной версии',`<p>Загрузка ваших расходов доступна в локальной версии с Go-сервером. В веб-версии используются только примерные данные.</p><button class="btn primary full" data-action="close">Понятно</button>`);return}modal('Загрузить расходы CSV',`<p>Формат: UTF-8, разделитель ";", целые суммы в рублях. Для расходов сумма отрицательная. Импорт добавляет записи к текущему сценарию, не заменяя выручку.</p><pre class="code-snippet">date;name;category;amount\n2026-10-27;Упаковка;Закупки;-3500</pre><form id="import-form"><div class="field"><label for="csv-file">CSV-файл до 50 КБ</label><input type="file" id="csv-file" accept=".csv,text/csv" required></div><div class="field-error" id="import-error" role="alert"></div><button class="btn primary full" type="submit">Импортировать расходы</button></form>`)}
async function ask(q){if(busy)return;q=q.trim();if(!q)return;if(q.length>2000){notify('Вопрос слишком длинный');return}const prior=chatMessages.filter(m=>m.mode!=='error').slice(-12).map(({role,content})=>({role,content}));chatMessages.push({role:'user',content:q});busy=true;if(page!=='assistant'){page='assistant';history.replaceState(null,'','#assistant')}render();const pending=document.createElement('div');pending.className='small-caption';pending.id='pending-message';pending.setAttribute('role','status');pending.textContent=aiConfigured?'Ритм изучает контекст…':'Ритм разбирает данные…';$('#messages').append(pending);scrollChat();try{const result=online?await post('/api/chat',{message:q,history:prior,period,uplift}):{answer:M.answer(q,M.dashboard(state,period,uplift),state),mode:'rules'};chatMessages.push({role:'assistant',content:result.answer,mode:result.mode})}catch(e){chatMessages.push({role:'assistant',content:e.message,mode:'error'})}finally{busy=false;if(page==='assistant')render()}}
function csvQuote(s){s=String(s);if(/^[\s]*[=+@-]/.test(s)&&!/^-[0-9]+$/.test(s))s="'"+s;return '"'+s.replace(/"/g,'""')+'"'}
function downloadCSV(){if(online){const a=document.createElement('a');a.href='/api/report.csv?period='+period;a.download='ritm-report.csv';a.click();return}const rows=[['date','name','category','amount']];for(const h of M.adjustedHistory(state,period)){rows.push([h.date,'Выручка минус возвраты','Выручка',h.revenue-h.refunds]);rows.push([h.date,'Операционные расходы','Расходы',-h.expenses])}for(const e of state.expenses)rows.push([e.date,e.name,e.category,-e.amount]);const blob=new Blob(['\ufeff'+rows.map(r=>r.map(csvQuote).join(';')).join('\r\n')],{type:'text/csv;charset=utf-8'});const url=URL.createObjectURL(blob),a=document.createElement('a');a.href=url;a.download='ritm-report.csv';a.click();setTimeout(()=>URL.revokeObjectURL(url),2000)}
document.addEventListener('click',async e=>{const b=e.target.closest('[data-go],[data-action],[data-period],[data-uplift],[data-pay],[data-advice],[data-ask]');if(!b)return;if(b.dataset.go){navigate(b.dataset.go);return}if(b.dataset.ask){if($('#modal').open)closeModal();ask(b.dataset.ask);return}if(b.dataset.period){period=Number(b.dataset.period);render();return}if(b.dataset.uplift!==undefined){uplift=Number(b.dataset.uplift);render();return}if(b.dataset.pay){payModal(b.dataset.pay);return}if(b.dataset.advice){b.disabled=true;try{if(online)await post('/api/advice/'+b.dataset.advice+'/toggle');else if(state.done.includes(b.dataset.advice))state.done=state.done.filter(v=>v!==b.dataset.advice);else state.done.push(b.dataset.advice);await sync();render()}catch(err){notify(err.message);b.disabled=false}return}const action=b.dataset.action;if(action==='close')closeModal();if(action==='expense')expenseModal();if(action==='export')downloadCSV();if(action==='import'){if($('#modal').open)closeModal();importModal()}if(action==='ai-settings')settingsModal();if(action==='demo-bank'){closeModal();notify('Ритм учитывает ваши записи и финансовый план.')}if(action==='bank-api')bankAPIModal();if(action==='score')scoreModal();if(action==='table'){const d=M.dashboard(state,period,uplift);modal('Показатели по дням',`<div class="table-scroll"><table class="data-table"><thead><tr><th>Дата</th><th>Выручка</th><th>Покупок</th><th>Чек</th></tr></thead><tbody>${d.history.map(h=>`<tr><td>${date(h.date)}</td><td>${money(h.revenue-h.refunds)}</td><td>${h.orders}</td><td>${money(h.orders?Math.floor((h.revenue-h.refunds)/h.orders):0)}</td></tr>`).join('')}</tbody></table></div>`)}if(action==='confirm-pay'){b.disabled=true;const before=M.dashboard(state,period,0).score;try{if(online)await post('/api/payments/'+b.dataset.id+'/pay');else state.payments.find(p=>p.id===b.dataset.id).paid=true;await sync();closeModal();render();notifyScore('Оплата учтена',before)}catch(err){notify(err.message);b.disabled=false}}if(action==='reset')modal('Вернуть исходный сценарий',`<p>Добавленные расходы и отметки оплаты будут удалены. Исходный сценарий кофейни восстановится.</p><div class="modal-actions"><button class="btn soft" data-action="close">Отмена</button><button class="btn primary" data-action="confirm-reset">Восстановить исходные данные</button></div>`);if(action==='confirm-reset'){b.disabled=true;try{if(online)state=await post('/api/reset');else{state=M.initial();saveLocal()}chatMessages=[];uplift=0;closeModal();render();notify('Исходные данные восстановлены')}catch(err){notify(err.message);b.disabled=false}}});
document.addEventListener('submit',async e=>{if(e.target.id==='chat-form'){e.preventDefault();const input=$('#chat-input');const q=input.value;input.value='';ask(q)}if(e.target.id==='expense-form'){e.preventDefault();const f=e.target,button=f.querySelector('[type=submit]'),data=Object.fromEntries(new FormData(f));data.amount=Number(data.amount);data.name=data.name.trim();if(/[<>\r\n\t]/.test(data.name)){$('#expense-error').textContent='Введите обычное название без HTML и переносов строк.';return}if(!data.name||!Number.isInteger(data.amount)||data.amount<=0||data.amount>100000000){$('#expense-error').textContent='Укажите название и целую положительную сумму.';return}button.disabled=true;try{if(online)await post('/api/expenses',data);else{state.expenses.push({...data,id:crypto.randomUUID()});saveLocal()}await sync();closeModal();render();notify('Расход добавлен. Баланс и прогноз обновлены.')}catch(err){$('#expense-error').textContent=err.message;button.disabled=false}}if(e.target.id==='import-form'){e.preventDefault();const f=$('#csv-file').files[0];if(!f)return;if(f.size>50000){$('#import-error').textContent='Файл больше 50 КБ';return}const button=e.target.querySelector('[type=submit]');button.disabled=true;try{const r=await post('/api/import',{csv:await f.text()});await sync();closeModal();render();notify(`Импортировано расходов: ${r.imported}`)}catch(err){$('#import-error').textContent=err.message;button.disabled=false}}});
document.addEventListener('input',e=>{if(e.target.id==='expense-search'){operationFilter=e.target.value;$('#expense-table').innerHTML=expensesTable()}});
document.addEventListener('submit',async e=>{if(e.target.id!=='ai-config-form')return;e.preventDefault();const button=e.target.querySelector('[type=submit]');button.disabled=true;button.textContent='Проверяем подключение…';const data=Object.fromEntries(new FormData(e.target));try{await post('/api/ai/config',data);aiConfigured=true;aiProvider='api';$('#ai-key').value='';closeModal();render();notify('Модель ответила. AI-помощник подключён.')}catch(err){$('#ai-error').textContent=err.message;button.disabled=false;button.textContent='Подключить и проверить'}finally{data.key=''}});
document.addEventListener('keydown',e=>{if(e.target.id==='chat-input'&&e.key==='Enter'&&!e.shiftKey){e.preventDefault();e.target.form.requestSubmit()}});
$('#close-modal').addEventListener('click',closeModal);$('#modal').addEventListener('click',e=>{if(e.target===$('#modal')){const r=e.target.getBoundingClientRect();if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)closeModal()}});$('#connect-bank').addEventListener('click',bankModal);
window.addEventListener('hashchange',()=>{page=location.hash.slice(1)||'pulse';if(!['pulse','analytics','payments','assistant','about'].includes(page))page='pulse';render();window.scrollTo({top:0,behavior:'instant'})});
async function init(){
  const runtime=$('#runtime-mode');
  if(location.protocol==='file:'){
    try{
      const saved=JSON.parse(localStorage.getItem('ritm-state-v1'));
      if(saved?.version===2&&Array.isArray(saved.expenses)&&Array.isArray(saved.payments)&&Array.isArray(saved.done))state=saved;
    }catch{}
  }else{
    try{
      const [health,saved]=await Promise.all([api('/api/health'),api('/api/state')]);
      if(health.status!=='ok'||saved.version!==2)throw Error('Не удалось загрузить данные');
      online=true;
      state=saved;
      aiConfigured=health.aiConfigured;
      aiProvider=health.provider||'';
    }catch(err){
      runtime.dataset.runtime='error';
      runtime.textContent='Данные недоступны';
      $('#page-content').innerHTML=`<section class="section-block"><h1>Не удалось загрузить данные</h1>
        <p role="alert">${esc(err.message||'Проверьте, запущен ли Ритм.')}</p>
        <button class="btn primary" id="retry-load">Повторить</button></section>`;
      $('#retry-load').addEventListener('click',()=>{
        $('#retry-load').disabled=true;
        runtime.textContent='Загрузка данных…';
        init();
      });
      return;
    }
  }
  const route=location.hash.slice(1);
  page=['pulse','analytics','payments','assistant','about'].includes(route)?route:'pulse';
  ready=true;
  $('#connect-bank').disabled=false;
  render();
  initConnection();
  initBusiness();
}
$('.skip').addEventListener('click',e=>{
  e.preventDefault();
  $('#main').focus();
});
init();
