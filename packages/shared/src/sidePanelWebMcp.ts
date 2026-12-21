import type { SidePanelWebMcpTool } from "@t3tools/contracts";

export const SIDE_PANEL_WEBMCP_PROTOCOL = "t3-side-panel-webmcp-v1" as const;
export const SIDE_PANEL_MAX_HTML_BYTES = 8 * 1024 * 1024;
export const SIDE_PANEL_MAX_PROMPT_SUGGESTION_CHARS = 8_000;
export const SIDE_PANEL_IFRAME_SANDBOX = "allow-scripts allow-forms" as const;
export const SIDE_PANEL_PERMISSIONS_POLICY =
  "camera=(), microphone=(), geolocation=(), payment=(), usb=(), bluetooth=(), display-capture=(), fullscreen=(), clipboard-read=(), clipboard-write=()" as const;

export const SIDE_PANEL_THEME_TOKEN_NAMES = [
  "background",
  "foreground",
  "card",
  "card-foreground",
  "popover",
  "popover-foreground",
  "primary",
  "primary-foreground",
  "secondary",
  "secondary-foreground",
  "muted",
  "muted-foreground",
  "accent",
  "accent-foreground",
  "border",
  "input",
  "ring",
  "destructive",
  "destructive-foreground",
  "success",
  "success-foreground",
  "warning",
  "warning-foreground",
  "info",
  "info-foreground",
  "code-background",
  "code-foreground",
  "radius",
  "control-radius",
  "font-sans",
  "font-mono",
  "app-scrollbar-thumb",
  "app-scrollbar-thumb-hover",
] as const;

export type SidePanelThemeTokens = Readonly<Record<string, string>>;

export type SidePanelHostToFrameMessage =
  | {
      readonly protocol: typeof SIDE_PANEL_WEBMCP_PROTOCOL;
      readonly type: "init";
      readonly channelId: string;
      readonly threadId: string;
      readonly theme: "dark" | "light";
      readonly themeTokens?: SidePanelThemeTokens;
    }
  | {
      readonly protocol: typeof SIDE_PANEL_WEBMCP_PROTOCOL;
      readonly type: "theme";
      readonly channelId: string;
      readonly theme: "dark" | "light";
      readonly themeTokens?: SidePanelThemeTokens;
    }
  | {
      readonly protocol: typeof SIDE_PANEL_WEBMCP_PROTOCOL;
      readonly type: "call";
      readonly channelId: string;
      readonly requestId: string;
      readonly name: string;
      readonly arguments: Record<string, unknown>;
    };

export type SidePanelFrameToHostMessage =
  | {
      readonly protocol: typeof SIDE_PANEL_WEBMCP_PROTOCOL;
      readonly type: "ready";
      readonly pluginKey: string;
    }
  | {
      readonly protocol: typeof SIDE_PANEL_WEBMCP_PROTOCOL;
      readonly type: "tools-changed";
      readonly channelId: string;
      readonly tools: ReadonlyArray<SidePanelWebMcpTool>;
    }
  | {
      readonly protocol: typeof SIDE_PANEL_WEBMCP_PROTOCOL;
      readonly type: "call-result";
      readonly channelId: string;
      readonly requestId: string;
      readonly ok: boolean;
      readonly result?: unknown;
      readonly error?: string;
    }
  | {
      readonly protocol: typeof SIDE_PANEL_WEBMCP_PROTOCOL;
      readonly type: "suggest-prompt";
      readonly channelId: string;
      readonly prompt: string;
      readonly label?: string;
    };

export interface SidePanelBootstrapOptions {
  readonly proxyBasePath: string;
  readonly pluginKey: string;
  readonly pluginId: string;
}

const escapeInlineScriptJson = (value: unknown): string =>
  JSON.stringify(value).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");

/**
 * Builds a strict path-scoped CSP for a proxied side panel so the iframe can talk only to
 * its own token-scoped proxy prefix—never to other T3 endpoints or external websites.
 */
export function buildSidePanelContentSecurityPolicy(options: {
  readonly origin: string;
  readonly proxyBasePath: string;
}): string {
  const normalizedOrigin = options.origin.replace(/\/+$/, "");
  const normalizedBase = options.proxyBasePath.replace(/\/+$/, "");
  const httpPrefix = `${normalizedOrigin}${normalizedBase}/`;
  const wsPrefix = httpPrefix.replace(/^http(s?):\/\//i, "ws$1://");
  return [
    "default-src 'none'",
    `script-src ${httpPrefix} 'unsafe-inline' blob:`,
    `style-src ${httpPrefix} 'unsafe-inline' blob:`,
    `img-src ${httpPrefix} data: blob:`,
    `font-src ${httpPrefix} data: blob:`,
    `media-src ${httpPrefix} data: blob:`,
    `connect-src ${httpPrefix} ${wsPrefix} data: blob:`,
    `worker-src ${httpPrefix} blob:`,
    "frame-src 'none'",
    "object-src 'none'",
    `base-uri ${httpPrefix}`,
    `form-action ${httpPrefix}`,
    `sandbox ${SIDE_PANEL_IFRAME_SANDBOX}`,
  ].join("; ");
}

/**
 * Rewrites root-relative HTML URL attributes (`href="/..."`, `src="/..."`, `action="/..."`)
 * so apps served under T3's authenticated proxy prefix work unchanged locally and remotely.
 */
export function rewriteSidePanelHtmlPaths(html: string, proxyBasePath: string): string {
  const normalizedBase = proxyBasePath.replace(/\/+$/, "");
  if (!normalizedBase) return html;
  const escapedBase = normalizedBase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const alreadyPrefixed = new RegExp(`^${escapedBase}(?:/|$)`);
  return html.replace(
    /\b(href|src|action)\s*=\s*(["'])(\/(?!\/)[^"']*)\2/gi,
    (match, attr: string, quote: string, pathValue: string) => {
      if (alreadyPrefixed.test(pathValue)) return match;
      return `${attr}=${quote}${normalizedBase}${pathValue}${quote}`;
    },
  );
}

/** Injects remote proxy URL rewriters, WebMCP (`document`/`navigator.modelContext`), and prompt suggestions. */
export function buildSidePanelBootstrapScript(options: SidePanelBootstrapOptions): string {
  const config = escapeInlineScriptJson({
    protocol: SIDE_PANEL_WEBMCP_PROTOCOL,
    basePath: options.proxyBasePath.replace(/\/+$/, ""),
    pluginKey: options.pluginKey,
    pluginId: options.pluginId,
  });

  return `<script data-t3-side-panel-bootstrap>(function(){
if(window.__t3SidePanelBootstrapped)return;
window.__t3SidePanelBootstrapped=true;
var CFG=${config};
var BASE=CFG.basePath;
var PROTO=CFG.protocol;

function rewritePath(input){
  if(typeof input!=="string"||!BASE)return input;
  if(input.startsWith("/")&&!input.startsWith("//")){
    if(input===BASE||input.startsWith(BASE+"/"))return input;
    return BASE+input;
  }
  try{
    var parsed=new URL(input,window.location.href);
    if(parsed.host===window.location.host&&parsed.pathname.startsWith("/")&&parsed.pathname!==BASE&&!parsed.pathname.startsWith(BASE+"/")){
      parsed.pathname=BASE+parsed.pathname;
      return parsed.toString();
    }
  }catch(_e){}
  return input;
}

// Storage throws in the opaque-origin sandbox, which breaks existing apps that read it at startup.
// Each panel gets its own copy in memory, gone on reload.
["localStorage","sessionStorage"].forEach(function(name){
  try{if(window[name])return;}catch(_e){}
  var proto={
    getItem:function(key){return Object.hasOwn(this,key)?this[key]:null;},
    setItem:function(key,value){this[key]=String(value);},
    removeItem:function(key){delete this[key];},
    clear:function(){for(var key in this)if(Object.hasOwn(this,key))delete this[key];},
    key:function(index){return Object.keys(this)[index]??null;},
    get length(){return Object.keys(this).length;}
  };
  Object.defineProperty(window,name,{value:Object.create(proto),configurable:true});
});

var origFetch=window.fetch;
if(typeof origFetch==="function"){
  window.fetch=function(input,init){
    if(typeof input==="string"){
      return origFetch.call(this,rewritePath(input),init);
    }
    if(input instanceof URL){
      return origFetch.call(this,rewritePath(input.toString()),init);
    }
    if(typeof Request!=="undefined"&&input instanceof Request){
      var nextUrl=rewritePath(input.url);
      if(nextUrl!==input.url){
        return origFetch.call(this,new Request(nextUrl,input),init);
      }
    }
    return origFetch.call(this,input,init);
  };
}

if(typeof XMLHttpRequest!=="undefined"){
  var origOpen=XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open=function(method,url){
    var args=Array.prototype.slice.call(arguments);
    if(typeof url==="string")args[1]=rewritePath(url);
    else if(url instanceof URL)args[1]=rewritePath(url.toString());
    return origOpen.apply(this,args);
  };
}

if(typeof EventSource!=="undefined"){
  var OrigES=EventSource;
  window.EventSource=function(url,init){
    return new OrigES(typeof url==="string"?rewritePath(url):url instanceof URL?rewritePath(url.toString()):url,init);
  };
  window.EventSource.prototype=OrigES.prototype;
}

if(typeof WebSocket!=="undefined"){
  var OrigWS=WebSocket;
  window.WebSocket=function(url,protocols){
    var target=typeof url==="string"?rewritePath(url):url instanceof URL?rewritePath(url.toString()):url;
    return protocols===undefined?new OrigWS(target):new OrigWS(target,protocols);
  };
  window.WebSocket.prototype=OrigWS.prototype;
  window.WebSocket.CONNECTING=OrigWS.CONNECTING;
  window.WebSocket.OPEN=OrigWS.OPEN;
  window.WebSocket.CLOSING=OrigWS.CLOSING;
  window.WebSocket.CLOSED=OrigWS.CLOSED;
}

// Dev servers hand scripts root-relative asset URLs: imported images, reloaded stylesheets, CSS url().
var origSetAttribute=Element.prototype.setAttribute;
Element.prototype.setAttribute=function(name,value){
  return origSetAttribute.call(this,name,/^(?:src|href|poster|action)$/i.test(name)?rewritePath(String(value)):value);
};
function rewriteSetter(type,prop,rewrite){
  var owner=type&&type.prototype;
  while(owner&&!Object.hasOwn(owner,prop))owner=Object.getPrototypeOf(owner);
  var desc=owner&&Object.getOwnPropertyDescriptor(owner,prop);
  if(!desc||!desc.set)return;
  Object.defineProperty(type.prototype,prop,{configurable:true,enumerable:desc.enumerable,get:desc.get,set:function(value){
    desc.set.call(this,typeof value==="string"?rewrite(value):value);
  }});
}
[window.HTMLImageElement,window.HTMLMediaElement,window.HTMLSourceElement,window.HTMLScriptElement].forEach(function(type){rewriteSetter(type,"src",rewritePath);});
[window.HTMLLinkElement,window.HTMLAnchorElement].forEach(function(type){rewriteSetter(type,"href",rewritePath);});
rewriteSetter(window.HTMLStyleElement,"textContent",function(css){
  return css.replace(/(url\\(\\s*["']?)(\\/(?!\\/)[^"')]*)/g,function(_match,open,url){return open+rewritePath(url);});
});

var channelId=null;
var threadId=null;
var currentTheme="dark";
var currentThemeTokens={};
var themeListeners=new Set();
var imperativeTools=new Map();
var declarativeTools=new Map();
var notifyScheduled=false;

function post(msg){
  try{window.parent.postMessage(msg,"*");}catch(_e){}
}

function serializeAnnotations(raw){
  if(!raw||typeof raw!=="object")return undefined;
  var out={};
  if(typeof raw.title==="string")out.title=raw.title;
  if(typeof raw.readOnlyHint==="boolean")out.readOnlyHint=raw.readOnlyHint;
  if(typeof raw.destructiveHint==="boolean")out.destructiveHint=raw.destructiveHint;
  if(typeof raw.idempotentHint==="boolean")out.idempotentHint=raw.idempotentHint;
  if(typeof raw.openWorldHint==="boolean")out.openWorldHint=raw.openWorldHint;
  return Object.keys(out).length>0?out:undefined;
}

function listDescriptors(){
  var merged=new Map();
  declarativeTools.forEach(function(entry,name){merged.set(name,entry.descriptor);});
  imperativeTools.forEach(function(entry,name){merged.set(name,entry.descriptor);});
  return Array.from(merged.values());
}

function flushTools(){
  notifyScheduled=false;
  if(!channelId)return;
  post({protocol:PROTO,type:"tools-changed",channelId:channelId,tools:listDescriptors()});
}

function scheduleNotify(){
  if(notifyScheduled)return;
  notifyScheduled=true;
  Promise.resolve().then(flushTools);
}

function scanDeclarativeForms(){
  if(!document.body)return;
  var forms=document.querySelectorAll("form[toolname]");
  var next=new Map();
  for(var i=0;i<forms.length;i++){
    var form=forms[i];
    var name=(form.getAttribute("toolname")||"").trim();
    if(!name)continue;
    var description=(form.getAttribute("tooldescription")||"").trim()||("Submit form "+name);
    var properties={};
    var required=[];
    var fields=form.querySelectorAll("input[name],select[name],textarea[name]");
    for(var j=0;j<fields.length;j++){
      var el=fields[j];
      var fname=el.getAttribute("name");
      if(!fname)continue;
      var fdesc=(el.getAttribute("toolparamdescription")||el.getAttribute("placeholder")||el.getAttribute("aria-label")||"").trim();
      var type="string";
      if(el.tagName==="INPUT"&&(el.type==="number"||el.type==="range"))type="number";
      else if(el.tagName==="INPUT"&&el.type==="checkbox")type="boolean";
      properties[fname]=fdesc?{type:type,description:fdesc}:{type:type};
      if(el.hasAttribute("required")&&required.indexOf(fname)===-1)required.push(fname);
    }
    var schema={type:"object",properties:properties};
    if(required.length>0)schema.required=required;
    (function(targetForm,toolName,toolDesc,toolSchema){
      next.set(toolName,{
        descriptor:{name:toolName,description:toolDesc,inputSchema:toolSchema},
        execute:function(args){
          var data=args&&typeof args==="object"?args:{};
          Object.keys(data).forEach(function(key){
            var field=targetForm.elements.namedItem(key);
            if(!field)return;
            if(field.type==="checkbox")field.checked=Boolean(data[key]);
            else field.value=String(data[key]);
            field.dispatchEvent(new Event("input",{bubbles:true}));
            field.dispatchEvent(new Event("change",{bubbles:true}));
          });
          var submitted=targetForm.dispatchEvent(new SubmitEvent("submit",{bubbles:true,cancelable:true}));
          return {submitted:submitted,form:toolName};
        }
      });
    })(form,name,description,schema);
  }
  declarativeTools=next;
  scheduleNotify();
}

function normalizeTool(tool){
  if(!tool||typeof tool!=="object")throw new TypeError("WebMCP tool must be an object.");
  var name=typeof tool.name==="string"?tool.name.trim():"";
  if(!name)throw new TypeError("WebMCP tool requires a non-empty name.");
  if(typeof tool.execute!=="function")throw new TypeError("WebMCP tool requires an execute function.");
  var description=typeof tool.description==="string"?tool.description:"";
  var inputSchema=tool.inputSchema&&typeof tool.inputSchema==="object"?tool.inputSchema:{type:"object",properties:{}};
  var annotations=serializeAnnotations(tool.annotations);
  var descriptor={name:name,description:description,inputSchema:inputSchema};
  if(annotations)descriptor.annotations=annotations;
  return {descriptor:descriptor,execute:tool.execute};
}

function suggestPrompt(prompt,opts){
  if(typeof prompt!=="string"||!prompt.trim()||!channelId)return false;
  var msg={protocol:PROTO,type:"suggest-prompt",channelId:channelId,prompt:prompt.trim()};
  if(opts&&typeof opts.label==="string"&&opts.label.trim())msg.label=opts.label.trim();
  post(msg);
  return true;
}

var modelContext={
  registerTool:function(tool,opts){
    var entry=normalizeTool(tool);
    var name=entry.descriptor.name;
    var signal=opts&&opts.signal;
    if(signal&&signal.aborted){
      return {unregister:function(){}};
    }
    imperativeTools.set(name,entry);
    scheduleNotify();
    var unregister=function(){
      if(imperativeTools.get(name)===entry){
        imperativeTools.delete(name);
        scheduleNotify();
      }
    };
    if(signal&&typeof signal.addEventListener==="function"){
      signal.addEventListener("abort",unregister,{once:true});
    }
    return {unregister:unregister};
  },
  unregisterTool:function(name){
    if(typeof name==="string"&&imperativeTools.delete(name.trim())){
      scheduleNotify();
    }
  },
  provideContext:function(ctx){
    imperativeTools.clear();
    if(ctx&&Array.isArray(ctx.tools)){
      for(var i=0;i<ctx.tools.length;i++){
        var entry=normalizeTool(ctx.tools[i]);
        imperativeTools.set(entry.descriptor.name,entry);
      }
    }
    scheduleNotify();
  },
  clearContext:function(){
    imperativeTools.clear();
    scheduleNotify();
  },
  getTools:function(){
    return listDescriptors();
  },
  suggestPrompt:suggestPrompt
};

try{Object.defineProperty(document,"modelContext",{value:modelContext,configurable:true});}catch(_e){document.modelContext=modelContext;}
try{Object.defineProperty(navigator,"modelContext",{value:modelContext,configurable:true});}catch(_e){navigator.modelContext=modelContext;}

function copyThemeTokens(){
  var copy={};
  Object.keys(currentThemeTokens).forEach(function(k){copy[k]=currentThemeTokens[k];});
  return copy;
}

window.t3SidePanel={
  pluginKey:CFG.pluginKey,
  pluginId:CFG.pluginId,
  getThreadId:function(){return threadId;},
  getTheme:function(){return currentTheme;},
  getThemeTokens:copyThemeTokens,
  suggestPrompt:suggestPrompt,
  onThemeChange:function(cb){
    if(typeof cb!=="function")return function(){};
    themeListeners.add(cb);
    return function(){themeListeners.delete(cb);};
  }
};

function applyTheme(theme,tokens){
  currentTheme=theme==="light"?"light":"dark";
  try{
    var root=document.documentElement;
    root.dataset.t3Theme=currentTheme;
    root.style.colorScheme=currentTheme;
    root.classList.toggle("dark",currentTheme==="dark");
    if(tokens&&typeof tokens==="object"){
      var nextTokens={};
      Object.keys(tokens).forEach(function(name){
        if(!/^[a-z0-9-]+$/i.test(name))return;
        var val=tokens[name];
        if(typeof val!=="string"||!val.trim())return;
        nextTokens[name]=val;
        root.style.setProperty("--t3-"+name,val);
        root.style.setProperty("--"+name,val);
      });
      currentThemeTokens=nextTokens;
    }
  }catch(_e){}
  var snapshot=copyThemeTokens();
  themeListeners.forEach(function(cb){try{cb(currentTheme,snapshot);}catch(_e){}});
}

function isAllowedPanelUrl(href){
  if(typeof href!=="string"||!href)return false;
  if(href.startsWith("#"))return true;
  try{
    var parsed=new URL(href,window.location.href);
    if(parsed.protocol!=="http:"&&parsed.protocol!=="https:")return false;
    if(parsed.host!==window.location.host)return false;
    if(!BASE)return true;
    return parsed.pathname===BASE||parsed.pathname.startsWith(BASE+"/");
  }catch(_e){
    return false;
  }
}

try{window.open=function(){return null;};}catch(_e){}
document.addEventListener("click",function(event){
  var node=event.target;
  while(node&&node.nodeType===1){
    if(node.tagName==="A"&&node.hasAttribute("href")){
      var href=node.getAttribute("href");
      if(href&&!isAllowedPanelUrl(href)){
        event.preventDefault();
        event.stopPropagation();
      }
      return;
    }
    node=node.parentElement;
  }
},true);

function toJsonSafe(value){
  if(value===undefined)return null;
  try{return JSON.parse(JSON.stringify(value));}catch(_e){return String(value);}
}

window.addEventListener("message",function(event){
  if(event.source!==window.parent)return;
  var data=event.data;
  if(!data||typeof data!=="object"||data.protocol!==PROTO)return;
  if(data.type==="init"&&typeof data.channelId==="string"){
    channelId=data.channelId;
    threadId=typeof data.threadId==="string"?data.threadId:null;
    if(typeof data.theme==="string")applyTheme(data.theme,data.themeTokens);
    scanDeclarativeForms();
    flushTools();
    return;
  }
  if(!channelId||data.channelId!==channelId)return;
  if(data.type==="theme"&&typeof data.theme==="string"){
    applyTheme(data.theme,data.themeTokens);
    return;
  }
  if(data.type==="call"&&typeof data.requestId==="string"&&typeof data.name==="string"){
    var entry=imperativeTools.get(data.name)||declarativeTools.get(data.name);
    if(!entry){
      post({protocol:PROTO,type:"call-result",channelId:channelId,requestId:data.requestId,ok:false,error:"Unknown WebMCP tool: "+data.name});
      return;
    }
    var args=data.arguments&&typeof data.arguments==="object"?data.arguments:{};
    var clientCtx={threadId:threadId,suggestPrompt:suggestPrompt};
    Promise.resolve().then(function(){return entry.execute(args,clientCtx);}).then(
      function(res){
        post({protocol:PROTO,type:"call-result",channelId:channelId,requestId:data.requestId,ok:true,result:toJsonSafe(res)});
      },
      function(err){
        var msg=err&&typeof err.message==="string"?err.message:String(err||"Tool execution failed");
        post({protocol:PROTO,type:"call-result",channelId:channelId,requestId:data.requestId,ok:false,error:msg});
      }
    );
  }
});

function startObserver(){
  scanDeclarativeForms();
  if(typeof MutationObserver!=="undefined"&&document.body){
    var obs=new MutationObserver(function(){scanDeclarativeForms();});
    obs.observe(document.body,{childList:true,subtree:true,attributes:true,attributeFilter:["toolname","tooldescription","name","required"]});
  }
}

if(document.readyState==="loading"){
  document.addEventListener("DOMContentLoaded",startObserver,{once:true});
}else{
  startObserver();
}

post({protocol:PROTO,type:"ready",pluginKey:CFG.pluginKey});
})();</script>`;
}

/**
 * Dev servers such as Vite import modules by root path (`/src/App.jsx`), also when hot reloading.
 * The map sends those under the proxy prefix; the longer second key leaves prefixed ones alone.
 */
function buildSidePanelImportMap(proxyBasePath: string): string {
  const base = `${proxyBasePath.replace(/\/+$/, "")}/`;
  return `<script type="importmap">${escapeInlineScriptJson({ imports: { "/": base, [base]: base } })}</script>`;
}

export function injectSidePanelBootstrap(html: string, options: SidePanelBootstrapOptions): string {
  const rewritten = rewriteSidePanelHtmlPaths(html, options.proxyBasePath);
  // Browsers that allow one import map per page would drop the panel's own.
  const importMap = /\btype\s*=\s*["']?importmap/i.test(rewritten)
    ? ""
    : buildSidePanelImportMap(options.proxyBasePath);
  const script = `${buildSidePanelBootstrapScript(options)}${importMap}`;
  const headMatch = /<head(?:\s[^>]*)?>/i.exec(rewritten);
  if (headMatch) {
    const insertAt = headMatch.index + headMatch[0].length;
    return `${rewritten.slice(0, insertAt)}${script}${rewritten.slice(insertAt)}`;
  }
  const htmlMatch = /<html(?:\s[^>]*)?>/i.exec(rewritten);
  if (htmlMatch) {
    const insertAt = htmlMatch.index + htmlMatch[0].length;
    return `${rewritten.slice(0, insertAt)}<head>${script}</head>${rewritten.slice(insertAt)}`;
  }
  return `${script}${rewritten}`;
}
