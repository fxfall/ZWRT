'use strict';
'require baseclass';
const paths={
 ont:'M3.5 9h17A1.5 1.5 0 0 1 22 10.5v5A1.5 1.5 0 0 1 20.5 17h-17A1.5 1.5 0 0 1 2 15.5v-5A1.5 1.5 0 0 1 3.5 9zM4.5 9l1.5-2h12l1.5 2M5.5 12h2v2h-2zM11 13h.1m2.5 0h.1m2.5 0h.1m2.5 0h.1',
 optical:'M6 16l-3 3m5-1 3-3m-6-1 5 5m0-10 5 5-4 4-5-5zM13 6l5 5m-2-6 1-2m3 4 2-1m-2 5 2 1',
 ethernet:'M5 4h14v12H5zM8 4v4m3-4v4m3-4v4m3-4v4M8 16v4h8v-4M9 12h6',

 projector:'M4 8h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2zM17 10a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5zM5 11h5m-5 3h3M5 17v2m14-2v2',speaker:'M6 5a6 2.5 0 0 1 12 0v14a6 2.5 0 0 1-12 0zM6 5a6 2.5 0 0 0 12 0M6 10h12M9 13h.1m3 0h.1m3 0h.1M9 16h.1m3 0h.1m3 0h.1M12 4h.1',
 cloud:'M6 18h12a4 4 0 0 0 .6-8A6.3 6.3 0 0 0 6.7 8.5 4.8 4.8 0 0 0 6 18z',
 handheld:'M3 6h18v12H3zM7 10v4m-2-2h4M15 10h.1M19 14h.1M10 9h4v6h-4z',switch:'M3 8h18v9H3zM4 8l2-3h12l2 3M5 11h2v3H5zm4 0h2v3H9zm4 0h2v3h-2zm4 0h2v3h-2zM5 18v1m14-1v1',ap:'M4 12h16v6H4zM7 15h.1m10 0h.1M6 8a9 9 0 0 1 12 0M9 10a4 4 0 0 1 6 0',mediaplayer:'M3 7h18v12H3zM7 10l5 3-5 3zM15 12h3m-3 3h3M7 4h10',
 plus:'M12 5v14M5 12h14',trash:'M4 7h16M9 7V4h6v3M6 7l1 14h10l1-14M10 10v7m4-7v7',
 bolt:'M13 2 4 14h7l-1 8 10-12h-7z',clock:'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 7v5l4 2',
 refresh:'M20 11a8 8 0 0 0-13-6L3 9m0-5v5h5m-4 4a8 8 0 0 0 13 6l4-4m0 5v-5h-5',
 search:'M10 3a7 7 0 1 0 0 14 7 7 0 1 0 0-14zM15 15l6 6',home:'M3 10 12 3l9 7v11h-6v-6H9v6H3z', fiber:'M3 12h5l3-5 3 10 3-5h4M3 5h2m14 14h2',network:'M5 4h14v7H5zM12 11v5M5 20v-4h14v4M3 20h4m10 0h4',devices:'M3 4h18v12H3zM8 20h8m-4-4v4',shield:'M12 3 4 6v6c0 5 4 7 8 9 4-2 8-4 8-9V6zM9 12l2 2 4-4',route:'M5 4v8a4 4 0 0 0 4 4h10m-4-4 4 4-4 4M5 8h10m-3-3 3 3-3 3',activity:'M3 13h4l3-8 4 14 3-6h4',chip:'M6 6h12v12H6zM9 9h6v6H9zM9 3v3m6-3v3M9 18v3m6-3v3M3 9h3m-3 6h3m12-6h3m-3 6h3',link:'M8 12h8M10 8 8 6a4 4 0 0 0-6 6l4 4a4 4 0 0 0 6 0m2-8a4 4 0 0 1 6 0l2 2a4 4 0 0 1-6 6l-2-2',tv:'M3 5h18v14H3zM8 22h8M8 2l4 3 4-3',game:'M8 8h8c2 0 4 1 5 5l1 3c.6 2-2 4-4 2l-3-3H9l-3 3c-2 2-5 0-4-2l1-3c1-4 3-5 5-5zm0 3v4m-2-2h4m5 0h.1m3 0h.1',usb:'M12 3v17m-3-14 3-3 3 3m-3 9-6-4V8m6 10 6-4v-3M4 6h4v3H4zm12 2h4v3h-4z',box:'M4 6 12 2l8 4v12l-8 4-8-4zM4 6l8 4 8-4m-8 4v12',settings:'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM12 2v3m0 14v3M2 12h3m14 0h3M5 5l2 2m10 10 2 2M5 19l2-2M17 7l2-2',terminal:'M3 4h18v16H3zM7 9l3 3-3 3m6 0h4',log:'M5 3h10l4 4v14H5zM15 3v5h4M8 12h8m-8 4h8',power:'M12 2v10m6-7a8 8 0 1 1-12 0',sun:'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM12 2v2m0 16v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1',moon:'M20 15a8 8 0 1 1-11-11 8 8 0 0 0 11 11z',menu:'M3 5h18M3 12h18M3 19h18',watch:'M8 7h8a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2zM9 7 10 2h4l1 5M9 17l1 5h4l1-5M12 10v3l2 1',phone:'M7 2h10v20H7zM10 19h4',laptop:'M5 4h14v12H5zM2 20h20l-3-4H5z',tablet:'M5 2h14v20H5zM11 19h2',nas:'M4 3h16v18H4zM7 7h10v4H7zm0 7h10v4H7zm0-5h.1M7 16h.1',printer:'M7 3h10v5H7zM4 8h16v9h-3v4H7v-4H4zM7 14h10v7',camera:'M3 7h14v11H3zM17 10l4-3v11l-4-3',router:'M3 12h18v7H3zM6 12V5m12 7V5M7 15h.1m4 0h.1m4 0h.1',iot:'M7 7h10v10H7zM3 12h4m10 0h4M12 3v4m0 10v4',download:'M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5',logout:'M4 3h9v18H4zM11 12h10m-3-3 3 3-3 3',edit:'M4 16 16 4l4 4L8 20H4z',info:'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zm0 8v5m0-8h.1'};
function node(name){const ns='http://www.w3.org/2000/svg', svg=document.createElementNS(ns,'svg'), p=document.createElementNS(ns,'path');svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('width','18');svg.setAttribute('height','18');svg.setAttribute('class','pg-icon');svg.setAttribute('data-pg-icon',paths[name]?name:'devices');svg.setAttribute('aria-hidden','true');svg.setAttribute('fill','none');p.setAttribute('d',paths[name]||paths.devices);p.setAttribute('stroke','currentColor');p.setAttribute('stroke-width','1.65');p.setAttribute('stroke-linecap','round');p.setAttribute('stroke-linejoin','round');svg.appendChild(p);return svg;}
// Conservative, local inference from an actual human-readable device
// label/model. No MAC vendor lookup or guess from a generic Android, PC,
// Switch or opaque hostname. Explicit profile icons always take precedence.
function infer(...labels){
 for(const raw of labels){
  if(typeof raw!=='string'||!raw||raw.length>128||/[<>\u0000-\u001f\u007f]/.test(raw))continue;
  const s=raw.normalize('NFKC').toLowerCase().replace(/[_-]+/g,' ');
  if(/\b(?:apple ?watch|watch[0-9]+|galaxy ?watch|sm r[0-9]{3,})\b|苹果手表/.test(s))return 'watch';
  if(/\b(?:ipad(?:\d+(?:[,.]\d+)?)?|pixel tablet|galaxy ?tab|sm [tx][0-9]{3,}|android tablet)\b|平板电脑/.test(s))return 'tablet';
  if(/\biphone(?:\d|\b)|\bandroid (?:phone|mobile)\b|\b(?:google )?pixel [0-9]+(?:a| pro)?\b|\bgalaxy [sazf][0-9]+\b|\bsm [agsf][0-9]{3,}|\bredmi note\b|手机/.test(s))return 'phone';
  if(/\b(?:macbook|thinkpad|laptop|notebook|chromebook)\b|笔记本/.test(s))return 'laptop';
  if(/\b(?:truenas|freenas|synology|qnap|unraid|nas)\b|群晖|威联通/.test(s))return 'nas';
  if(/\b(?:steam deck|nintendo switch|ps vita|psvita|psv|rog ally|legion go)\b|掌机/.test(s))return 'handheld';
  if(/\b(?:playstation|ps[345]|xbox)\b|游戏机/.test(s))return 'game';
  if(/\b(?:apple tv|chromecast|nvidia shield|fire tv|set top box|stb)\b|机顶盒|高清播放器/.test(s))return 'mediaplayer';
  if(/\b(?:projector|xgimi|jmgo)\b|投影仪|投影机|极米|坚果投影/.test(s))return 'projector';
  if(/\b(?:smart speaker|homepod|echo dot|nest audio|tmall genie)\b|天猫精灵|小爱音箱|智能音箱/.test(s))return 'speaker';
  if(/\b(?:smart tv|android tv|google tv|oled tv)\b|电视机/.test(s))return 'tv';
  if(/\b(?:wireless ap|wifi ap|access point)\b/.test(s))return 'ap';
  if(/\b(?:network switch|ethernet switch)\b|交换机/.test(s))return 'switch';
  if(/\b(?:network router|wifi router|wireless router)\b|路由器/.test(s))return 'router';
  if(/\b(?:printer|laserjet|officejet|deskjet|pixma)\b|打印机/.test(s))return 'printer';
  if(/\b(?:ip camera|security camera|webcam)\b|摄像头/.test(s))return 'camera';
  if(/sensor$|\bsensor\b|\b(?:esp32|esp8266|iot)\b|传感器/.test(s))return 'iot';
 }
 return 'devices';
}
return baseclass.extend({node:node,infer, chinese:{devices:'台式电脑',phone:'手机',watch:'手表',laptop:'笔记本电脑',tablet:'平板电脑',tv:'电视',projector:'投影仪',speaker:'智能音箱',game:'游戏机',handheld:'掌机',switch:'交换机',ap:'AP',mediaplayer:'高清播放器',router:'路由器',nas:'NAS',printer:'打印机',camera:'摄像头',iot:'物联网设备',box:'其他设备'}, presets:{devices:'Desktop',phone:'Phone',watch:'Watch',laptop:'Laptop',tablet:'Tablet',tv:'TV',projector:'Projector',speaker:'Smart speaker',game:'Game console',handheld:'Handheld console',switch:'Switch',ap:'Wi-Fi AP',mediaplayer:'HD media player',router:'Router',nas:'NAS',printer:'Printer',camera:'Camera',iot:'IoT',box:'Other'}});
