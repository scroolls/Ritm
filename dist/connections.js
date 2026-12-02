'use strict';
function providerName(){return aiProvider==='chatgpt'?'ChatGPT · ваш план':aiProvider==='ollama'?'Локальная модель Ollama':aiConfigured?'Модель через API':'Модель не подключена'}
async function connectionSettings(){
  const title='Настройки помощника';
  if(!online){
    modal(title,`<p>Подключение модели доступно при запуске с сервером Ритма. Сейчас помощник отвечает по правилам.</p>
      <button class="btn primary full" data-action="close">Закрыть</button>`);
    return;
  }
  modal(title,'<p id="connection-loading" role="status">Загружаем настройки…</p>');
  const pending=$('#connection-loading');
  let status={},statusUnavailable=false;
  try{status=await api('/api/chatgpt/status')}catch{statusUnavailable=true}
  if(!pending.isConnected||!$('#modal').open)return;
  modal(title,`
    ${statusUnavailable?'<p role="status">Статус ChatGPT сейчас недоступен.</p>':''}
    <div class="connect-option"><div><strong>ChatGPT</strong>
      <p>${status.sharing?'Аккаунт подключён. Выберите модель.':'Использует лимиты подходящей подписки.'}</p></div>
      <button class="btn secondary" data-connection="${status.sharing?'chatgpt-model':'chatgpt-start'}">${status.sharing?'Выбрать модель':'Continue with ChatGPT'}</button></div>
    ${status.connected?`<div class="connection-account"><span>${esc(status.email||'ChatGPT подключён')}</span>
      <a href="https://chatgpt.com/settings/usage" target="_blank" rel="noopener noreferrer">Использование</a>
      <button class="text-btn" data-connection="chatgpt-logout">Отключить</button></div>`:''}
    <div class="connect-option"><div><strong>Ollama</strong><p>Модель на вашем компьютере.</p></div>
      <button class="btn secondary" data-connection="ollama">Выбрать</button></div>
    <div class="connect-option"><div><strong>Совместимый API</strong><p>Ключ и тариф вашего провайдера.</p></div>
      <button class="btn secondary" data-connection="api">Настроить</button></div>
    <p class="inline-note">Ритм отправляет модели финансовую сводку и вопрос.</p>`);
}
function apiSettingsModal(){modal('Подключить модель через API',`<p>Проверка отправит один короткий запрос. После перезапуска потребуется подключиться заново. Запросы оплачиваются по тарифу провайдера.</p><form id="ai-config-form" autocomplete="off"><div class="field"><label for="ai-base">Адрес API</label><input id="ai-base" name="baseURL" type="url" value="https://api.openai.com/v1" required></div><div class="field"><label for="ai-model">Доступная модель</label><input id="ai-model" name="model" placeholder="Идентификатор модели провайдера" maxlength="200" required></div><div class="field"><label for="ai-key">API-ключ</label><input id="ai-key" name="key" type="password" autocomplete="new-password" minlength="8" maxlength="1000" required></div><p class="inline-note">Для ответов выбранная модель получает финансовую сводку.</p><div class="field-error" id="ai-error" role="alert"></div><button class="btn primary full" type="submit">Подключить и проверить</button></form>`)}
function ollamaSettings(){modal('Подключить Ollama',`<p>Сначала запустите Ollama и загрузите модель. Затем укажите её имя.</p><form id="ollama-form"><div class="field"><label for="ollama-model">Имя установленной модели</label><input id="ollama-model" name="model" value="qwen2.5:3b" maxlength="200" required></div><p class="inline-note">Ритм проверит модель по адресу Ollama, заданному при запуске сервера.</p><div class="field-error" id="ollama-error" role="alert"></div><button class="btn primary full" type="submit">Проверить локальную модель</button></form>`)}
async function chatGPTModels(){
  const title='Использовать ваш план ChatGPT';
  modal(title,'<p id="chatgpt-models-loading" role="status">Загружаем модели, доступные подключённому аккаунту…</p>');
  const pending=$('#chatgpt-models-loading');
  let content;
  try{
    const {models}=await api('/api/chatgpt/models');
    if(!models.length)throw Error('Каталог моделей пуст. Проверьте разрешение на использование плана.');
    const options=models.map(model=>
      `<option value="${esc(model.slug)}">${esc(model.display_name||model.slug)}</option>`).join('');
    content=`
      <p>Ответы будут использовать ваш план ChatGPT или доступные кредиты в пределах его настроек.</p>
      <form id="chatgpt-model-form">
        <div class="field"><label for="chatgpt-model">Модель вашего аккаунта</label>
          <select id="chatgpt-model" name="model">${options}</select></div>
        <p class="inline-note">Доступ к модели подтверждается успешно завершённым ответом.
          <a class="text-btn" href="https://chatgpt.com/settings/usage" target="_blank" rel="noopener noreferrer">Управлять использованием</a></p>
        <div class="field-error" id="chatgpt-error" role="alert"></div>
        <button class="btn primary full" type="submit">Выбрать модель</button>
      </form>`;
  }catch(error){
    content=`<p role="alert">${esc(error.message)}</p><button class="btn primary full" data-action="close">Закрыть</button>`;
  }
  if(pending.isConnected&&$('#modal').open)modal(title,content);
}
async function initConnection(){if(!online)return;try{const s=await api('/api/chatgpt/status');if(s.error)notify(s.error);if(s.sharing&&aiProvider!=='chatgpt')await chatGPTModels()}catch{}}
document.addEventListener('click',async e=>{const b=e.target.closest('[data-connection]');if(!b)return;const action=b.dataset.connection;if(action==='api'){apiSettingsModal();return}if(action==='ollama'){ollamaSettings();return}if(action==='chatgpt-model'){chatGPTModels();return}if(action==='chatgpt-start'){b.disabled=true;b.textContent='Открываем вход…';try{const r=await post('/api/chatgpt/start',{});const u=new URL(r.url);if(u.protocol!=='https:'||u.hostname!=='auth.openai.com')throw Error('Неожиданный адрес авторизации');window.location.assign(u.href)}catch(err){notify(err.message);b.disabled=false;b.textContent='Continue with ChatGPT'}}if(action==='chatgpt-logout'){b.disabled=true;try{const r=await post('/api/chatgpt/logout',{});aiConfigured=false;aiProvider='';closeModal();render();notify(r.revoked?'Подключение ChatGPT отключено':'Отключено локально. Отзыв сессии подтвердите в настройках ChatGPT.')}catch(err){notify(err.message);b.disabled=false}}});
document.addEventListener('submit',async e=>{if(e.target.id==='ollama-form'){e.preventDefault();const b=e.target.querySelector('[type=submit]');b.disabled=true;b.textContent='Проверяем модель…';try{await post('/api/ai/config',{provider:'ollama',model:$('#ollama-model').value});aiConfigured=true;aiProvider='ollama';closeModal();render();notify('Локальная модель ответила. Помощник подключён.')}catch(err){$('#ollama-error').textContent=err.message;b.disabled=false;b.textContent='Проверить локальную модель'}}if(e.target.id==='chatgpt-model-form'){e.preventDefault();const b=e.target.querySelector('[type=submit]');b.disabled=true;try{await post('/api/chatgpt/select',{model:$('#chatgpt-model').value});aiConfigured=true;aiProvider='chatgpt';closeModal();render();notify('Ритм использует ваш план ChatGPT. Можно отправить вопрос.')}catch(err){$('#chatgpt-error').textContent=err.message;b.disabled=false}}});
