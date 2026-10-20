// Relay only the synthetic fixture through the sanctioned session CDP endpoint.
const base = process.env.CDP_BASE_URL;
if (!base) throw new Error('CDP_BASE_URL from browser_status is required');
const origin = 'https://agora-project-preview.example.com';
const tabs = await (await fetch(base + '/json/list')).json();
const tab = tabs.find((entry) => entry.type === 'page');
if (!tab) throw new Error('Session browser has no page');
const url = new URL(tab.webSocketDebuggerUrl); url.host = new URL(base).host;
const socket = new WebSocket(url);
await new Promise((resolve,reject) => {socket.addEventListener('open',resolve,{once:true});socket.addEventListener('error',reject,{once:true});});
let seq = 0;
const waiting = new Map();
function call(method,params = {}) {
  return new Promise((resolve,reject) => {
    const id = ++seq;
    const timeout = setTimeout(() => {waiting.delete(id);reject(new Error('CDP timeout'));},10000);
    waiting.set(id,{resolve,reject,timeout}); socket.send(JSON.stringify({id,method,params}));
  });
}
socket.addEventListener('message',(event) => {
  const message = JSON.parse(event.data);
  if (message.id) {
    const pending = waiting.get(message.id); if (!pending) return;
    waiting.delete(message.id);clearTimeout(pending.timeout);
    if (message.error) pending.reject(new Error(message.error.message)); else pending.resolve(message.result);
  } else if (message.method === 'Fetch.requestPaused') {
    const {requestId,request} = message.params;
    const requested = new URL(request.url);
    if (requested.origin !== origin) {void call('Fetch.continueRequest',{requestId});return;}
    void (async () => {
      const response = await fetch('http://127.0.0.1:8793' + requested.pathname + requested.search,{redirect:'manual'});
      const responseHeaders = [...response.headers].filter(([name]) => !['connection','transfer-encoding','content-encoding','content-length'].includes(name)).map(([name,value]) => ({name,value}));
      await call('Fetch.fulfillRequest',{requestId,responseCode:response.status,responseHeaders,body:Buffer.from(await response.arrayBuffer()).toString('base64')});
    })().catch(() => call('Fetch.failRequest',{requestId,errorReason:'Failed'}));
  }
});
await call('Fetch.enable',{patterns:[{urlPattern:origin+'/*',requestStage:'Request'}]});
await call('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:'light'}]});
console.log('Synthetic fixture relay ready');
for (const signal of ['SIGTERM','SIGINT']) process.on(signal,() => {void call('Fetch.disable').finally(() => {socket.close();process.exit(0);});});
