// ═══════════════════════════════════════════════════════════════════════════
// COMMAND MODE — live command-center map for large ops. Two operation types:
//   • 'command' (General Command)  — flood night, big multi-call events
//   • 'missing' (Missing Person)   — adds a subject profile, last-seen pin,
//                                     auto search grid, and member breadcrumb trails
// Admin starts an op; added members auto-share GPS; the lead + any admin +
// on-duty dispatchers see the live map. Runs alongside normal dispatch.
//
// Globals from index.html (shared classic-script scope): SESSION, STATE, firebase,
// showToast, loadGoogleMapsAPI, MAPS_API_KEY, _onDutyDispatchUnits, geocodeCallAddress,
// cardTown, escapeHTML, cleanLabel, CALL_TYPE_LABELS, sendWA, sendPush, save, renderCalls,
// _nextCallNumAtomic (optional).
// ═══════════════════════════════════════════════════════════════════════════
(function(){
  'use strict';
  var CM_STALE_MS = 10*60*1000;
  var CM_SHARE_MS = 30*1000;
  var CM_TRAIL_MAX = 40;
  var _cmState=null, _cmLocs={}, _cmLog=[], _cmExtraPics=[];
  var _cmMap=null, _cmMarkers={}, _cmCallMarkers={}, _cmSectorMarkers={}, _cmGridShapes={}, _cmTrails={}, _cmLastSeenMk=null;
  var _cmShareTimer=null, _cmUnsub={}, _cmCallCoords={}, _cmLoggedCalls={}, _cmReady=false, _cmSectorArm=false;
  var _cmView='calls', _cmCallFilter='all', _cmCallSearch='', _cmTick=null, _cmSelCall=null, _cmNewCallArm=false;
  var _cmPick={};   // start/add member selection: unit → true
  var _cmHist=[];   // loaded commandHistory records for the Logs viewer
  var _cmSeenStatus={}, _cmClosedHandled={};   // detect calls that flip to done while an op is open
  var _cmDrawMode='off';   // 'off' | 'draw' | 'erase'
  var _cmDrawLines=[];      // live google Polyline objects keyed by drawing id
  var _cmDrawObjs={};       // id → Polyline
  var _cmCurDraw=null;      // in-progress {id,points,poly}
  var _cmWatchId=null;      // navigator.geolocation.watchPosition handle
  var _cmWakeLock=null;     // Screen Wake Lock — keeps the screen/tab awake while sharing (foreground only)
  var _cmBreadcrumbSel={};  // unit → true: checked in roster, show breadcrumb trail on map
  var _cmAutoRemoved={};    // callId+'|'+unit → true: dispatcher manually took them off, don't re-add

  function U(u){ return String(u||'').replace(/^BC-?/i,'').trim(); }
  function myUnit(){ return (typeof SESSION!=='undefined'&&SESSION&&SESSION.unit)?U(SESSION.unit):''; }
  function db(){ return firebase.firestore(); }
  function fsReady(){ return typeof firebase!=='undefined'&&firebase.apps&&firebase.apps.length; }

  function cmIsActive(){ return !!(_cmState&&_cmState.active); }
  function cmType(){ return (_cmState&&_cmState.type)||'command'; }
  function cmIsMissing(){ return cmType()==='missing'; }
  function cmLeadUnit(){ return _cmState?U(_cmState.leadUnit):''; }
  function cmMembers(){ return (_cmState&&Array.isArray(_cmState.members))?_cmState.members:[]; }
  function cmIsMember(){ var u=myUnit(); return cmMembers().some(function(m){ return U(m.unit)===u; }); }
  function cmViewers(){ return (_cmState&&Array.isArray(_cmState.viewers))?_cmState.viewers:[]; }
  function cmIsViewer(){ var u=myUnit(); return cmViewers().some(function(v){ return U(v.unit)===u; }); }
  function cmAmAdmin(){ return typeof SESSION!=='undefined'&&SESSION&&SESSION.role==='admin'; }
  function cmAmSearchSup(){ try{ if(typeof _myRoleStr==='function') return _myRoleStr().indexOf('search supervisor')>=0; }catch(e){} return typeof SESSION!=='undefined'&&SESSION&&String((SESSION.roleStr||'')+' '+(SESSION.role||'')).toLowerCase().indexOf('search supervisor')>=0; }
  function cmAmDispatcher(){ return typeof SESSION!=='undefined'&&SESSION&&SESSION.role==='dispatch'; }
  function cmAmOnDuty(){ try{ return (_onDutyDispatchUnits()||[]).map(U).indexOf(myUnit())>=0; }catch(e){ return false; } }
  // Missing Person: admins AND on-duty dispatchers get automatic staff access (off-duty
  // dispatchers still need the roster). Command Mode: any admin or dispatcher, on-duty or not.
  function _cmAutoStaff(){ return cmIsMissing()?(cmAmAdmin()||cmAmOnDuty()):(cmAmAdmin()||cmAmDispatcher()); }
  // Staff (admin/dispatch/equipment), the lead, and explicitly-added watchers can always
  // open the map. Plain roster members get the map ONLY during a Missing Person search —
  // in Command Mode they do not (they get Join Chat + command contacts, not the live map).
  function cmCanView(){
    if(!cmIsActive()) return false;
    if(myUnit()===cmLeadUnit()||cmAmAdmin()||cmIsViewer()) return true; // lead, admin, explicit watchers: always
    // Missing Person: dispatchers see the map ONLY if they're on the roster; plain members
    // never see it unless added as a watcher (covered by cmIsViewer above).
    if(cmIsMissing()) return cmAmDispatcher()&&cmIsMember();
    // Command Mode: on-duty/staff dispatchers auto; plain members get no map.
    return _cmAutoStaff();
  }

  // ── Init ──────────────────────────────────────────────────────────────────
  function initCommandMode(){
    if(_cmReady) return; if(!fsReady()){ setTimeout(initCommandMode,800); return; }
    _cmReady=true;
    try{
      db().collection('config').doc('commandMode').onSnapshot(function(doc){
        _cmState=doc.exists?doc.data():null; _cmOnStateChange();
      }, function(e){
        // Asked before sign-in was ready (fresh sign-in, or a phone that restores it slowly): the
        // database refuses and never calls back. Wait for the sign-in, then ask again (Dec 16 2026).
        console.warn('[command] state sub',e&&e.code);
        var again=function(){ var u=null; try{ u=firebase.auth().currentUser; }catch(x){} if(!u){ setTimeout(again,1000); return; } _cmReady=false; initCommandMode(); };
        setTimeout(again,1500);
      });
    }catch(e){ console.warn('[command] init',e); }
  }
  function _cmOnStateChange(){
    var shouldShare=cmIsActive()&&(cmIsMember()||myUnit()===cmLeadUnit());
    if(shouldShare) _cmStartShare(); else _cmStopShare();
    if(cmIsActive()) _cmAttachLive(); else _cmDetachLive();
    if(cmIsActive()&&cmIsMissing()&&myUnit()===cmLeadUnit()) _cmStartAutoNudge(); else _cmStopAutoNudge();
    if(cmIsActive()&&myUnit()===cmLeadUnit()) _cmStartDispatchSync(); else _cmStopDispatchSync();
    _cmRenderBanner(); _cmSyncSettingsButton(); _cmSyncCommsButton();
    if(document.getElementById('cmOverlay')){ if(!cmCanView()) closeCommandView(); else _cmRefreshView(); }
  }
  // ── Auto-nudge: while the lead's device is open during a Missing Person search, ping
  // anyone whose GPS has gone stale to reopen the app — no need to tap Nudge manually.
  // Runs only on the lead's device so it never double-sends from multiple viewers.
  var _cmNudgeTimer=null, _cmLastNudge={};
  var CM_NUDGE_STALE_MS=3*60*1000, CM_NUDGE_COOLDOWN_MS=5*60*1000, CM_NUDGE_TICK_MS=60*1000;
  function _cmStartAutoNudge(){ if(_cmNudgeTimer) return; _cmNudgeTimer=setInterval(_cmAutoNudgeTick,CM_NUDGE_TICK_MS); }
  function _cmStopAutoNudge(){ if(_cmNudgeTimer){ clearInterval(_cmNudgeTimer); _cmNudgeTimer=null; } }
  function _cmAutoNudgeTick(){
    if(!cmIsActive()||!cmIsMissing()||myUnit()!==cmLeadUnit()) return;
    var now=Date.now();
    cmMembers().forEach(function(mm){
      var u=U(mm.unit); if(u===cmLeadUnit()) return;
      var loc=_cmLocs[u]; var staleFor=loc?(now-(loc.at||0)):Infinity;
      if(staleFor<CM_NUDGE_STALE_MS) return;
      if(now-(_cmLastNudge[u]||0)<CM_NUDGE_COOLDOWN_MS) return;
      _cmLastNudge[u]=now;
      try{ sendPush({ target:'unit', unit:u, title:'🔍 Your location stopped', body:'Open the app to share it again. With 2 members, one keeps the app open and the other navigates.', url:'/cobc-dispatch/', urgent:false }); _cmAddLog('📍 Auto-nudged BC-'+u+' (no signal '+Math.round(staleFor/60000)+'m)','roster'); }catch(e){}
    });
  }
  // ── Dispatcher shift-change sync: as new dispatchers come on duty during an active op,
  // add them to the roster too — old dispatchers/members already on it are NEVER removed,
  // this only appends anyone newly on-duty who isn't already there. Runs on the lead's device.
  var _cmDispatchSyncTimer=null;
  function _cmStartDispatchSync(){ if(_cmDispatchSyncTimer) return; _cmDispatchSyncTimer=setInterval(_cmDispatchSyncTick,5*60*1000); }
  function _cmStopDispatchSync(){ if(_cmDispatchSyncTimer){ clearInterval(_cmDispatchSyncTimer); _cmDispatchSyncTimer=null; } }
  // Roster changes (Nov 2026): add or remove only the given members on the server, so two
  // people joining or leaving at the same moment can't drop each other.
  function _cmRosterChange(addList, removeUnits){
    var ref=db().collection('config').doc('commandMode');
    return firebase.firestore().runTransaction(function(tx){
      return tx.get(ref).then(function(s){
        var cur=(((s.data()||{}).members)||[]).slice(), rm={};
        (removeUnits||[]).forEach(function(u){ rm[U(u)]=1; });
        var next=cur.filter(function(m){ return !rm[U(m.unit)]; }), have={};
        next.forEach(function(m){ have[U(m.unit)]=1; });
        (addList||[]).forEach(function(a){ if(a && !have[U(a.unit)]){ next.push(a); have[U(a.unit)]=1; } });
        tx.update(ref, { members: next });
        return next;
      });
    });
  }
  function _cmDispatchSyncTick(){
    if(!cmIsActive()||myUnit()!==cmLeadUnit()) return;
    try{
      var onDuty=(_onDutyDispatchUnits()||[]).map(U);
      var have={}; cmMembers().forEach(function(m){ have[U(m.unit)]=1; });
      var toAdd=onDuty.filter(function(u){ return u&&!have[u]; });
      if(!toAdd.length) return;
      var mem=(STATE.members||[]);
      var members=cmMembers().concat(toAdd.map(function(u){ var m=mem.find(function(x){ return U(x.unit||x.id)===u; }); return { unit:u, name:m?((m.firstName||m.name||'')+' '+(m.lastName||'')).trim():'' }; }));
      _cmRosterChange(members.slice(cmMembers().length), []).then(function(next){
        if(_cmState) _cmState.members=next;
        _cmAddLog('👥 Added incoming on-duty dispatcher(s) to roster: '+toAdd.map(function(u){ return 'BC-'+u; }).join(', '),'roster');
      }).catch(function(){});
    }catch(e){}
  }
  function _cmAttachLive(){
    if(!_cmUnsub.locs){
      _cmUnsub.locs=db().collection('commandLocations').onSnapshot(function(snap){
        _cmLocs={}; snap.forEach(function(d){ var v=d.data(); if(v&&v.unit!=null) _cmLocs[U(v.unit)]=v; });
        if(document.getElementById('cmOverlay')) _cmRefreshView();
      }, function(e){ console.warn('[command] locs',e); });
    }
    if(!_cmUnsub.log){
      _cmUnsub.log=db().collection('commandLog').orderBy('at','desc').limit(500).onSnapshot(function(snap){
        _cmLog=snap.docs.map(function(d){ return d.data(); }).filter(function(e){ return e.channel!=='photo'; });
        try{ _cmDetectNewComms(); }catch(e){}
        if(document.getElementById('cmLogList')) _cmRenderLog();
      }, function(e){ console.warn('[command] log',e); });
    }
    // More photos of the missing person: each is its own small record, so phones with weak signal
    // don't re-download every picture whenever the search changes. Cleared with the log at the end.
    if(!_cmUnsub.pics && cmIsMissing()){
      _cmUnsub.pics=db().collection('commandLog').where('channel','==','photo').onSnapshot(function(snap){
        _cmExtraPics=snap.docs.map(function(d){ var v=d.data(); return { id:d.id, at:v.at||0, src:v.photo||'' }; })
          .filter(function(p){ return _CM_PIC_OK.test(p.src); }).sort(function(a,b){ return a.at-b.at; });
        _cmDrawPics();
      }, function(e){ console.warn('[command] photos',e); });
    }
  }
  var _CM_PIC_OK=/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+\/=]+$/, CM_MAX_PICS=6;
  // All photos of the missing person in this search: main one first.
  function _cmPics(){
    var s=(_cmState&&_cmState.subject)||{}, t0=(_cmState&&_cmState.startedAt)||0, a=s.photo?[{src:s.photo,main:true}]:[];
    return a.concat(_cmExtraPics.filter(function(p){ return p.at>=t0; }));
  }
  function _cmPicRow(){
    var a=_cmPics(); if(a.length<2) return '';
    return '<div style="display:flex;gap:8px;overflow-x:auto;padding:8px 0 4px;">'+a.map(function(p,i){ return '<img src="'+p.src+'" onclick="event.stopPropagation();cmPhotoView(this.src,true)" alt="Photo '+(i+1)+' of '+a.length+', tap to enlarge" style="width:58px;height:58px;border-radius:10px;object-fit:cover;flex-shrink:0;cursor:zoom-in;border:1px solid rgba(148,163,184,.5);"/>'; }).join('')+'</div>';
  }
  function _cmDrawPics(){ var e=document.getElementById('cmInfoPics'); if(e) e.innerHTML=_cmPicRow(); if(document.getElementById('cmOverlay')&&cmIsMissing()) _cmRenderMissingCard(); }
  function _cmDetachLive(){ ['locs','log','pics'].forEach(function(k){ if(_cmUnsub[k]){ try{_cmUnsub[k]();}catch(e){} _cmUnsub[k]=null; } }); _cmLocs={}; _cmLog=[]; _cmExtraPics=[]; }

  // ── Location sharing + breadcrumb trail ────────────────────────────────────
  var _cmGeoOff=false;   // this phone is blocking location
  function _cmSetGeoOff(v){ if(_cmGeoOff!==v){ _cmGeoOff=v; _cmRenderBanner(); } }
  function cmGeoHelp(){ _cmSheet('📍 Location is off','<div style="font-size:14px;color:#374151;line-height:1.55;">Command can\'t see you on the map until you allow location.<br><br><b>iPhone:</b> Settings → Privacy &amp; Security → Location Services → Safari Websites → While Using.<br><br><b>Android:</b> Settings → Apps → COBC Dispatch → Permissions → Location → Allow.<br><br>Then close this app and open it again.</div>'); }
  // ── Android app 1.2+: the phone itself shares the location, also with the screen off or in a
  // pocket (Dec 2026). iPhone, browsers and older Android apps keep sharing while the app is open.
  var _cmNatOn=false, _cmNatBusy=false, _cmNatWant=false, _cmNatSwept=false;
  function _cmNative(){ try{ var C=window.Capacitor; return (C&&C.isNativePlatform&&C.isNativePlatform()&&C.isPluginAvailable&&C.isPluginAvailable('SearchLocation'))?C.Plugins.SearchLocation:null; }catch(e){ return null; } }
  function _cmNatOk(v){ try{ var k='cobc_bg_location_ok'; if(v!==undefined) localStorage.setItem(k,v); return localStorage.getItem(k)||''; }catch(e){ return ''; } }
  // Asked once, before the phone's own location question.
  function _cmNatAsk(){
    if(document.getElementById('cmLocAsk')) return;
    var ov=document.createElement('div'); ov.id='cmLocAsk'; ov.style.cssText='position:fixed;inset:0;z-index:10070;background:rgba(0,0,0,.65);display:flex;align-items:center;justify-content:center;padding:18px;';
    ov.innerHTML='<div role="dialog" aria-label="Share your location" style="background:#fff;border-radius:18px;max-width:380px;width:100%;padding:22px;box-sizing:border-box;"><div style="font-size:19px;font-weight:800;color:#111827;margin-bottom:8px;">📍 Share your location?</div>'
      +'<div style="font-size:15px;color:#374151;line-height:1.5;">You are on a '+(cmIsMissing()?'search':'command night')+'. COBC Dispatch collects your location so command can see you on the map, <b>even when the app is closed or the screen is off</b>.<br><br>It stops when you leave or when the '+(cmIsMissing()?'search':'night')+' ends. A notification shows the whole time, with a Stop button.</div>'
      +'<button data-v="yes" style="width:100%;margin-top:18px;background:#1e3a5f;color:#fff;border:none;border-radius:12px;padding:14px;font-size:16px;font-weight:800;cursor:pointer;font-family:inherit;">Share my location</button>'
      +'<button data-v="open" style="width:100%;margin-top:8px;background:#f1f5f9;color:#111827;border:none;border-radius:12px;padding:13px;font-size:15px;font-weight:700;cursor:pointer;font-family:inherit;">Only while the app is open</button></div>';
    ov.onclick=function(e){ var b=e.target.closest('button'); if(!b) return; ov.remove(); _cmNatOk(b.dataset.v); if(_cmNatWant) _cmStartShare(); };
    document.body.appendChild(ov);
  }
  function _cmNatStart(){
    var P=_cmNative(); if(!P||_cmNatOn||_cmNatBusy) return; if(_cmNatTimer&&!arguments[0]) return; if(document.visibilityState!=='visible') return;   // Android allows a start only while the app is on screen
    var u=null; try{ u=firebase.auth().currentUser; }catch(e){} if(!u||!u.refreshToken) { setTimeout(function(){ if(_cmNatWant) _cmNatStart(); },3000); return; }
    var o=firebase.app().options; _cmNatBusy=true;
    P.start({ unit:myUnit(), name:(SESSION&&SESSION.name)||'', refreshToken:u.refreshToken, apiKey:o.apiKey, project:o.projectId, startedAt:(_cmState&&_cmState.startedAt)||0, missing:cmIsMissing() })
      .then(function(){ _cmNatBusy=false; _cmNatOn=true; _cmSetGeoOff(false); if(!_cmNatWant) _cmNatStop(); else _cmRenderBanner(); })
      .catch(function(e){ _cmNatBusy=false; if(e&&e.code==='denied'){ _cmSetGeoOff(true); _cmNatWatch(); } else if(!e||e.code!=='background'){ _cmNatOk('open'); if(_cmNatWant) _cmStartShare(); } });
  }
  // Refused (or another permission question was up at that moment): start as soon as it is allowed.
  var _cmNatTimer=null;
  function _cmNatWatch(){
    if(_cmNatTimer) return;
    _cmNatTimer=setInterval(function(){
      if(!_cmNatWant||_cmNatOn){ clearInterval(_cmNatTimer); _cmNatTimer=null; return; } if(document.visibilityState!=='visible') return;
      var P=_cmNative(); if(P) P.status().then(function(r){ if(r&&r.allowed&&!_cmNatOn) _cmNatStart(true); }).catch(function(){});
    },4000);
  }
  function _cmNatStop(){ var P=_cmNative(); _cmNatOn=false; if(P) try{ P.stop().catch(function(){}); }catch(e){} }
  // Back on screen: start it if it isn't running (added to a search while the phone was away, or Stop was tapped).
  document.addEventListener('visibilitychange',function(){
    if(document.visibilityState!=='visible'||!_cmNatWant||_cmNatOk()!=='yes') return; var P=_cmNative(); if(!P) return;
    P.status().then(function(r){ _cmNatOn=!!(r&&r.running); if(!_cmNatOn&&(r&&r.allowed)) _cmNatStart(true); }).catch(function(){});
  });
  function _cmStartShare(){
    if(_cmNative()){
      _cmNatWant=true;
      if(_cmNatOk()==='yes'){ if(!_cmWakeLock) _cmRequestWakeLock(); _cmNatStart(); return; }
      if(_cmNatOk()!=='open'){ _cmNatAsk(); return; }
    }
    if(_cmShareTimer||_cmWatchId!=null||!navigator.geolocation) return;
    var MOVE_M=25; // meters of movement (e.g. a turn) that trigger an early write, ahead of the 30s heartbeat
    var lastWrite=null; // {lat,lng,at}
    var pendingPos=null;
    function dist(a,b){ var R=6371000,dLat=(b.lat-a.lat)*Math.PI/180,dLng=(b.lng-a.lng)*Math.PI/180,la=a.lat*Math.PI/180,lb=b.lat*Math.PI/180; var h=Math.sin(dLat/2)*Math.sin(dLat/2)+Math.cos(la)*Math.cos(lb)*Math.sin(dLng/2)*Math.sin(dLng/2); return R*2*Math.atan2(Math.sqrt(h),Math.sqrt(1-h)); }
    function doWrite(pos,appendTrail){
      var u=myUnit(); if(!u) return;
      var ref=db().collection('commandLocations').doc(u);
      var pt={lat:pos.lat,lng:pos.lng,at:Date.now()};
      var base={unit:u,name:(SESSION&&SESSION.name)||'',lat:pt.lat,lng:pt.lng,at:pt.at};
      if(appendTrail) base.trail=firebase.firestore.FieldValue.arrayUnion(pt);
      ref.set(base,{merge:true}).then(function(){
        if(appendTrail) ref.get().then(function(d){ var t=(d.data()||{}).trail||[]; if(t.length>CM_TRAIL_MAX){ ref.update({trail:t.slice(-CM_TRAIL_MAX)}).catch(function(){}); } });
      }).catch(function(){});
      lastWrite=pt;
    }
    _cmWatchId=navigator.geolocation.watchPosition(function(pos){
      _cmSetGeoOff(false); pendingPos={lat:pos.coords.latitude,lng:pos.coords.longitude};
      // No point on file yet, or moved far enough to matter (e.g. turned a corner) — write now
      // instead of waiting for the 30s heartbeat, so the breadcrumb trail catches the turn.
      if(!lastWrite||dist(lastWrite,pendingPos)>=MOVE_M) doWrite(pendingPos,true);
    }, function(err){ if(err&&err.code===1) _cmSetGeoOff(true); }, {enableHighAccuracy:true,maximumAge:10000,timeout:30000});
    // 30s heartbeat: keeps "last update" fresh (for staleness/no-signal) even while
    // stationary or moving less than MOVE_M — skips if a movement-triggered write already
    // covered this window, so it never doubles up the write cost.
    _cmShareTimer=setInterval(function(){
      if(pendingPos&&(!lastWrite||Date.now()-lastWrite.at>=CM_SHARE_MS-500)) doWrite(pendingPos,false);
    },CM_SHARE_MS);
    _cmRequestWakeLock();
  }
  // Keeps the screen on while a roster member has this app in the foreground, so a dashboard-
  // mounted phone doesn't sleep mid-drive. Wake locks auto-release when the tab is hidden
  // (e.g. switching to a maps app), so we re-request on visibilitychange while still sharing.
  function _cmRequestWakeLock(){
    try{
      if(!('wakeLock' in navigator)||!_cmWakeLockPref()) return;
      navigator.wakeLock.request('screen').then(function(wl){ _cmWakeLock=wl; wl.addEventListener('release',function(){ _cmWakeLock=null; }); }).catch(function(){});
    }catch(e){}
  }
  function _cmWakeLockPref(){ try{ return localStorage.getItem('cmWakeLockOff')!=='1'; }catch(e){ return true; } }
  function cmToggleWakeLock(checked){
    try{ localStorage.setItem('cmWakeLockOff', checked?'0':'1'); }catch(e){}
    if(checked) _cmRequestWakeLock(); else _cmReleaseWakeLock();
    _cmRenderBanner();
  }
  function _cmReleaseWakeLock(){ try{ if(_cmWakeLock){ _cmWakeLock.release().catch(function(){}); } }catch(e){} _cmWakeLock=null; }
  document.addEventListener('visibilitychange', function(){ if(document.visibilityState==='visible'&&(_cmShareTimer||_cmNatWant)&&!_cmWakeLock) _cmRequestWakeLock(); });
  function _cmStopShare(){ if(_cmNatWant||!_cmNatSwept){ _cmNatWant=false; _cmNatSwept=true; _cmNatStop(); var ask=document.getElementById('cmLocAsk'); if(ask) ask.remove(); } if(_cmShareTimer){ clearInterval(_cmShareTimer); _cmShareTimer=null; } if(_cmWatchId!=null&&navigator.geolocation){ navigator.geolocation.clearWatch(_cmWatchId); _cmWatchId=null; } _cmReleaseWakeLock(); }

  // ── Member banner ──────────────────────────────────────────────────────────
  function _cmRenderBanner(){
    var iAmStaff=_cmAutoStaff();
    // Banners + Join Chat are only for roster members/lead, or staff (admin/dispatcher)
    // who get it automatically — a plain viewer/watcher who is neither gets nothing.
    var amMember=cmIsMember()||myUnit()===cmLeadUnit()||iAmStaff;
    var amWatcherOnly=!amMember&&cmIsViewer();
    var show=cmIsActive()&&(amMember||amWatcherOnly)&&!document.getElementById('cmOverlay');
    var el=document.getElementById('cmMemberBanner');
    if(!show){ if(el) el.remove(); return; }
    if(!el){ el=document.createElement('div'); el.id='cmMemberBanner';
      el.style.cssText='position:fixed;left:0;right:0;z-index:9600;background:linear-gradient(90deg,#7f1d1d,#b91c1c);color:#fff;padding:6px 12px;display:flex;align-items:center;justify-content:space-between;gap:10px;font-size:12px;font-weight:700;box-shadow:0 -2px 8px rgba(0,0,0,.3);';
      document.body.appendChild(el);
    }
    var _bar=document.querySelector('.tabbar'); el.style.bottom=(_bar?_bar.getBoundingClientRect().height:0)+'px';
    if(amWatcherOnly){
      el.style.background='linear-gradient(90deg,#1e3a5f,#0e7490)';
      el.innerHTML='<span style="display:flex;align-items:center;gap:8px;min-width:0;"><span style="width:9px;height:9px;border-radius:50%;background:#93c5fd;box-shadow:0 0 0 3px rgba(147,197,253,.35);flex-shrink:0;animation:cmPulse 1.6s infinite;"></span><span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">'+(cmIsMissing()?'Watching the Missing Person search':'Watching Command Mode')+'</span></span>'
        +'<button onclick="openCommandView()" style="background:#fff;color:#0e7490;border:none;border-radius:8px;padding:6px 12px;font-size:11px;font-weight:800;cursor:pointer;flex-shrink:0;">🗺️ Open Map</button>';
      if(!document.getElementById('cmPulseStyle')){ var s0=document.createElement('style'); s0.id='cmPulseStyle'; s0.textContent='@keyframes cmPulse{0%,100%{opacity:1}50%{opacity:.35}}'
        +'@keyframes cmSlideDown{from{transform:translateY(-16px);opacity:0}to{transform:translateY(0);opacity:1}}'
        +'@keyframes cmGrad{0%{background-position:0% 50%}100%{background-position:200% 50%}}'
        +'.cmCommsPulse{background-image:linear-gradient(90deg,#1d4ed8,#22d3ee,#1d4ed8,#22d3ee)!important;background-size:200% 100%!important;animation:cmGrad 1.1s linear infinite!important;box-shadow:0 0 0 2px rgba(34,211,238,.5)!important;}';
        document.head.appendChild(s0); }
      return;
    }
    el.style.background='linear-gradient(90deg,#7f1d1d,#b91c1c)';
    var label=_cmGeoOff?'<u onclick="cmGeoHelp()" style="cursor:pointer;">⚠️ Location is off. Tap to fix</u>':(cmIsMember()||myUnit()===cmLeadUnit())?(cmIsMissing()?'Search on · sharing location':'Command on · sharing location'):(cmIsMissing()?'Missing Person search on':'Command on');
    var wlOn=_cmWakeLockPref();
    el.innerHTML='<span style="display:flex;align-items:center;gap:6px;min-width:0;"><span style="width:7px;height:7px;border-radius:50%;background:#fca5a5;box-shadow:0 0 0 3px rgba(252,165,165,.35);flex-shrink:0;animation:cmPulse 1.6s infinite;"></span><span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">'+label+'</span></span>'
      +'<span style="display:flex;gap:6px;align-items:center;flex-shrink:0;"><label style="display:flex;align-items:center;gap:4px;cursor:pointer;font-size:10px;font-weight:700;white-space:nowrap;"><span style="position:relative;width:28px;height:16px;flex-shrink:0;"><input type="checkbox" onchange="cmToggleWakeLock(this.checked)" '+(wlOn?'checked':'')+' style="opacity:0;position:absolute;inset:0;margin:0;cursor:pointer;z-index:1;"><span style="position:absolute;inset:0;background:'+(wlOn?'#22c55e':'rgba(255,255,255,.25)')+';border-radius:9px;transition:background .15s;"></span><span style="position:absolute;top:2px;left:'+(wlOn?'14px':'2px')+';width:12px;height:12px;background:#fff;border-radius:50%;transition:left .15s;"></span></span>Screen on</label><button onclick="cmMemberSignOut()" style="background:rgba(255,255,255,.18);color:#fff;border:1px solid rgba(255,255,255,.4);border-radius:8px;padding:6px 12px;font-size:12px;font-weight:800;cursor:pointer;'+((cmIsMember()&&myUnit()!==cmLeadUnit())?'':'display:none;')+'">Leave</button></span>';
    if(!document.getElementById('cmPulseStyle')){ var s=document.createElement('style'); s.id='cmPulseStyle'; s.textContent='@keyframes cmPulse{0%,100%{opacity:1}50%{opacity:.35}}'
      +'@keyframes cmSlideDown{from{transform:translateY(-16px);opacity:0}to{transform:translateY(0);opacity:1}}'
      +'@keyframes cmGrad{0%{background-position:0% 50%}100%{background-position:200% 50%}}'
      +'.cmCommsPulse{background-image:linear-gradient(90deg,#1d4ed8,#22d3ee,#1d4ed8,#22d3ee)!important;background-size:200% 100%!important;animation:cmGrad 1.1s linear infinite!important;box-shadow:0 0 0 2px rgba(34,211,238,.5)!important;}';
      document.head.appendChild(s); }
  }
  function cmMemberSignOut(){
    if(!confirm('Leave? You will stop sharing your location and be taken off the roster and any calls.')) return;
    var u=myUnit(); _cmStopShare();
    try{ db().collection('commandLocations').doc(u).delete().catch(function(){}); }catch(e){}
    try{ _cmRosterChange([], [u]).catch(function(){}); }catch(e){}
    if(_cmState) _cmState.members=cmMembers().filter(function(m){ return U(m.unit)!==u; });
    (STATE.calls||[]).forEach(function(c){
      if(c.status!=='open'&&c.status!=='active') return;
      if(!(c.responders||[]).some(function(r){ return U(r.unit)===u; })) return;
      _cmAutoRemoved[c.id+'|'+u]=1;
      c.responders=(c.responders||[]).filter(function(r){ return U(r.unit)!==u; });
      try{ if(typeof window._updateMyResponderEntry==='function') window._updateMyResponderEntry(c.id, function(){ return null; });
           else db().collection('calls').doc(String(c.id)).update({ responders:c.responders }); }catch(e){}
    });
    try{ if(typeof save==='function') save(); if(typeof renderCalls==='function') renderCalls(); if(typeof renderHome==='function') renderHome(); }catch(e){}
    showToast('You left. Location sharing is off');
  }

  // ── Member/dispatcher chat panel (bottom-half popup from the banner) ─────────
  var _cmMChatTab='members';
  // Who can see all three channels (Dispatch · Members · Notes): admin, dispatch, equipment.
  function _cmCanSeeAllChats(){ try{ var r=(SESSION&&SESSION.role||'').toLowerCase(); if(r==='admin'||r==='dispatch'||r==='equipment') return true; var me=(STATE.members||[]).find(function(m){ return U(m.unit||m.id)===myUnit(); }); var rr=me?String(me.role||'').toLowerCase():''; return rr.indexOf('admin')>=0||rr.indexOf('dispatch')>=0||rr.indexOf('equipment')>=0; }catch(e){ return false; } }
  function cmMemberChat(){ var p=document.getElementById('cmMemberChatPanel'); if(p){ p.remove(); return; } p=document.createElement('div'); p.id='cmMemberChatPanel'; p.style.cssText='position:fixed;left:0;right:0;bottom:0;height:56vh;z-index:9650;background:#fff;border-radius:20px 20px 0 0;box-shadow:0 -8px 30px rgba(0,0,0,.45);display:flex;flex-direction:column;overflow:hidden;'; document.body.appendChild(p); ['cmBannerChatBtn','cmChatBtn','cmNoteBtn'].forEach(_cmClearPulse); document.querySelectorAll('.cmChatTopBtn').forEach(function(b){ b.classList.remove('cmCommsPulse'); }); _cmRenderMemberChat(); }
  function cmMemberChatTab(t){ _cmMChatTab=t; _cmRenderMemberChat(); }
  function _cmRenderMemberChat(){
    var p=document.getElementById('cmMemberChatPanel'); if(!p) return;
    var defs=_cmCanSeeAllChats()?[{k:'dispatch',label:'💬 Dispatch'},{k:'members',label:'👥 Members'},{k:'note',label:'📝 Notes'}]:[{k:'members',label:'👥 Members'}];
    if(!defs.some(function(d){ return d.k===_cmMChatTab; })) _cmMChatTab=defs[0].k;
    var tabs=defs.map(function(d){ var on=_cmMChatTab===d.k; return '<button onclick="cmMemberChatTab(\''+d.k+'\')" style="flex:1;padding:9px 6px;border:none;border-radius:9px;font-family:inherit;font-size:12px;font-weight:800;cursor:pointer;background:'+(on?'#1e3a5f':'#f1f5f9')+';color:'+(on?'#fff':'#64748b')+';">'+d.label+'</button>'; }).join('');
    var msgs=(_cmLog||[]).filter(function(e){ return (e.channel||'note')===_cmMChatTab; }).slice().reverse();
    var list=msgs.map(function(e){ var t=new Date(e.at||0).toLocaleTimeString('en-US',{hour:'numeric',minute:'2-digit'}); var mine=U(e.by)===myUnit(); var inner=e.photo?('<img src="'+e.photo+'" onclick="cmPhotoView(this.src)" alt="Photo, tap to enlarge" style="max-width:200px;max-height:240px;border-radius:10px;display:block;cursor:pointer;"/>'):('<div style="max-width:82%;background:'+(mine?'#dbeafe':'#f1f5f9')+';color:#0f172a;border-radius:12px;padding:8px 11px;font-size:13px;line-height:1.4;">'+_cmBoldCalls(escapeHTML(e.text||''))+'</div>'); return '<div style="display:flex;flex-direction:column;align-items:'+(mine?'flex-end':'flex-start')+';margin-bottom:8px;">'+inner+'<div style="font-size:10px;color:#94a3b8;margin-top:2px;">'+(e.by?'BC-'+U(e.by)+' · ':'')+t+'</div></div>'; }).join('')||'<div style="padding:16px;color:#9ca3af;font-size:13px;text-align:center;">No messages yet.</div>';
    p.innerHTML='<div style="flex-shrink:0;display:flex;align-items:center;justify-content:space-between;padding:12px 14px;border-bottom:1px solid #eef2f7;"><div style="font-size:15px;font-weight:800;color:#0f172a;">'+(cmIsMissing()?'🔍 Search Chat':'🎖️ Command Chat')+'</div><button onclick="cmMemberChat()" style="background:#f1f5f9;border:none;border-radius:50%;width:30px;height:30px;font-size:15px;cursor:pointer;color:#64748b;">✕</button></div>'
      +'<div style="flex-shrink:0;display:flex;gap:6px;padding:10px 12px 0;">'+tabs+'</div>'
      +'<div id="cmMChatList" style="flex:1;overflow-y:auto;-webkit-overflow-scrolling:touch;padding:12px;">'+list+'</div>'
      +'<div style="flex-shrink:0;display:flex;gap:8px;align-items:center;padding:10px 12px calc(env(safe-area-inset-bottom) + 12px);border-top:1px solid #eef2f7;"><label style="flex-shrink:0;width:42px;height:42px;display:flex;align-items:center;justify-content:center;background:#f1f5f9;border-radius:10px;font-size:19px;cursor:pointer;">📷<input type="file" accept="image/*" multiple onchange="cmMemberChatPhoto(event)" style="display:none;"/></label><input id="cmMChatInput" placeholder="Message '+(_cmMChatTab==='dispatch'?'dispatch':'members')+'…" onkeydown="if(event.key===\'Enter\')cmMemberChatSend()" style="flex:1;padding:12px;border:1.5px solid #ddd;border-radius:10px;font-size:14px;box-sizing:border-box;"/><button onclick="cmMemberChatSend()" style="background:#1e3a5f;color:#fff;border:none;border-radius:10px;padding:0 18px;font-weight:800;font-size:14px;cursor:pointer;">Send</button></div>';
    setTimeout(function(){ var l=document.getElementById('cmMChatList'); if(l) l.scrollTop=l.scrollHeight; var i=document.getElementById('cmMChatInput'); if(i) i.focus(); },30);
  }
  function cmMemberChatSend(){ var i=document.getElementById('cmMChatInput'); if(!i) return; var t=(i.value||'').trim(); if(!t) return; var isNote=_cmMChatTab==='note'; var entry={ at:Date.now(), text:t, kind:isNote?'note':'chat', channel:_cmMChatTab, by:myUnit() }; _cmLog=_cmLog||[]; _cmLog.unshift(entry); _cmAddLog(t,isNote?'note':'chat',_cmMChatTab); i.value=''; _cmRenderMemberChat(); }
  // Full-screen photo: pinch, double-tap, mouse wheel or the + and − buttons to zoom; drag to move around.
  // gallery=true: ‹ › buttons or a swipe go through all photos of the missing person.
  function cmPhotoView(src,gallery){
    if(!src) return; var old=document.getElementById('cmPhotoView'); if(old) old._close();
    var ov=document.createElement('div'); ov.id='cmPhotoView'; ov.setAttribute('role','dialog'); ov.setAttribute('aria-label','Photo');
    ov.style.cssText='position:fixed;inset:0;z-index:100002;background:rgba(0,0,0,.96);overflow:hidden;touch-action:none;user-select:none;-webkit-user-select:none;';
    var bs='position:absolute;width:52px;height:52px;border-radius:50%;border:1px solid rgba(255,255,255,.35);background:rgba(20,20,20,.8);color:#fff;font-size:26px;font-weight:700;line-height:1;cursor:pointer;display:flex;align-items:center;justify-content:center;font-family:inherit;padding:0;';
    ov.innerHTML='<img alt="Photo" draggable="false" style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain;transform-origin:50% 50%;-webkit-touch-callout:none;pointer-events:none;"/>'
      +'<button data-a="x" aria-label="Close photo" style="'+bs+'top:calc(env(safe-area-inset-top) + 12px);right:14px;">✕</button>'
      +'<div data-n style="position:absolute;top:calc(env(safe-area-inset-top) + 26px);left:0;right:0;text-align:center;color:#fff;font-size:15px;font-weight:700;pointer-events:none;text-shadow:0 1px 4px #000;"></div>'
      +'<button data-a="p" aria-label="Previous photo" style="'+bs+'top:calc(50% - 26px);left:10px;">‹</button>'
      +'<button data-a="n" aria-label="Next photo" style="'+bs+'top:calc(50% - 26px);right:10px;">›</button>'
      +'<button data-a="-" aria-label="Zoom out" style="'+bs+'bottom:calc(env(safe-area-inset-bottom) + 24px);left:calc(50% - 62px);">−</button>'
      +'<button data-a="+" aria-label="Zoom in" style="'+bs+'bottom:calc(env(safe-area-inset-bottom) + 24px);left:calc(50% + 10px);">+</button>';
    var im=ov.querySelector('img'), z=1,x=0,y=0, P={}, last=null, tap=0, moved=false, sx=0, multi=false; im.src=src;
    var list=gallery?_cmPics().map(function(p){ return p.src; }):[src], at=Math.max(0,list.indexOf(src));
    function go(d){ if(list.length<2) return; at=(at+d+list.length)%list.length; z=1;x=0;y=0; im.src=list[at]; label(); draw(); }
    function label(){ var m=list.length>1; ov.querySelector('[data-n]').textContent=m?((at+1)+' of '+list.length):''; ov.querySelector('[data-a="p"]').style.display=ov.querySelector('[data-a="n"]').style.display=m?'flex':'none'; }
    function draw(){
      z=Math.max(1,Math.min(6,z)); var W=ov.clientWidth,H=ov.clientHeight,f=Math.min(W/(im.naturalWidth||W),H/(im.naturalHeight||H));
      var mx=Math.max(0,((im.naturalWidth||W)*f*z-W)/2), my=Math.max(0,((im.naturalHeight||H)*f*z-H)/2);
      x=Math.max(-mx,Math.min(mx,x)); y=Math.max(-my,Math.min(my,y));
      im.style.transform='translate('+x+'px,'+y+'px) scale('+z+')'; ov.dataset.zoom=z.toFixed(2);
    }
    function zoomTo(nz,cx,cy){ nz=Math.max(1,Math.min(6,nz)); var px=cx-ov.clientWidth/2,py=cy-ov.clientHeight/2,k=nz/z; x=px-(px-x)*k; y=py-(py-y)*k; z=nz; draw(); }
    function pts(){ return Object.keys(P).map(function(k){ return P[k]; }); }
    function mark(){ var p=pts(); last=p.length>1?{x:(p[0].x+p[1].x)/2,y:(p[0].y+p[1].y)/2,d:Math.hypot(p[0].x-p[1].x,p[0].y-p[1].y)}:(p[0]?{x:p[0].x,y:p[0].y,d:0}:null); }
    function key(e){ if(e.key==='Escape'){ e.stopPropagation(); ov._close(); } else if(e.key==='ArrowRight') go(1); else if(e.key==='ArrowLeft') go(-1); }
    ov._close=function(){ document.removeEventListener('keydown',key,true); window.removeEventListener('resize',draw); ov.remove(); };
    ov.addEventListener('click',function(e){ e.stopPropagation(); var b=e.target.closest('button'); if(!b) return; var a=b.dataset.a; if(a==='x') ov._close(); else if(a==='p'||a==='n') go(a==='n'?1:-1); else zoomTo(a==='+'?z*1.6:z/1.6,ov.clientWidth/2,ov.clientHeight/2); });
    ov.addEventListener('pointerdown',function(e){ if(e.target.closest('button')) return; P[e.pointerId]={x:e.clientX,y:e.clientY}; if(pts().length===1){ moved=false; multi=false; sx=e.clientX; } else { moved=true; multi=true; } try{ ov.setPointerCapture(e.pointerId); }catch(_){} mark(); });
    ov.addEventListener('pointermove',function(e){ if(!P[e.pointerId]||!last) return; P[e.pointerId]={x:e.clientX,y:e.clientY}; var o=last; var p=pts();
      var n=p.length>1?{x:(p[0].x+p[1].x)/2,y:(p[0].y+p[1].y)/2,d:Math.hypot(p[0].x-p[1].x,p[0].y-p[1].y)}:{x:p[0].x,y:p[0].y,d:0};
      if(p.length===1&&!moved&&Math.hypot(n.x-o.x,n.y-o.y)<6) return; moved=true;
      x+=n.x-o.x; y+=n.y-o.y; if(n.d&&o.d) zoomTo(z*n.d/o.d,n.x,n.y); else draw(); last=n; });
    function up(e){ if(!P[e.pointerId]) return; delete P[e.pointerId]; mark(); if(e.type==='pointerup'&&!multi&&z<1.05&&!pts().length&&Math.abs(e.clientX-sx)>50){ go(e.clientX<sx?1:-1); return; } if(e.type==='pointerup'&&!moved&&!pts().length){ var t=Date.now(); if(t-tap<320){ tap=0; zoomTo(z>1.05?1:2.5,e.clientX,e.clientY); } else tap=t; } }
    ov.addEventListener('pointerup',up); ov.addEventListener('pointercancel',up);
    ov.addEventListener('wheel',function(e){ e.preventDefault(); zoomTo(z*Math.exp(-e.deltaY*0.002),e.clientX,e.clientY); },{passive:false});
    ['touchstart','touchmove','touchend'].forEach(function(t){ ov.addEventListener(t,function(e){ e.stopPropagation(); if(t==='touchmove'&&e.cancelable) e.preventDefault(); },{passive:false}); });
    document.addEventListener('keydown',key,true); window.addEventListener('resize',draw);
    document.body.appendChild(ov); im.onload=draw; label(); draw();
  }
  // Anyone in an active op can attach a photo to the chat (downscaled JPEG stored inline).
  function cmMemberChatPhoto(ev){
    var fs=[].slice.call((ev&&ev.target&&ev.target.files)||[]), tab=_cmMChatTab; if(fs.length>CM_MAX_PICS) showToast('Sending the first '+CM_MAX_PICS+' photos'); fs.slice(0,CM_MAX_PICS).forEach(function(f){ _cmReadChatPhoto(f,tab); }); if(ev&&ev.target) ev.target.value='';
  }
  function _cmReadChatPhoto(f, channel){
    var rd=new FileReader();
    rd.onload=function(){ var img=new Image(); img.onload=function(){
      var max=1000, sc=Math.min(1, max/Math.max(img.width,img.height));
      var cv=document.createElement('canvas'); cv.width=Math.round(img.width*sc); cv.height=Math.round(img.height*sc);
      cv.getContext('2d').drawImage(img,0,0,cv.width,cv.height);
      var data=cv.toDataURL('image/jpeg',0.6);
      var isNote=channel==='note'; var entry={ at:Date.now(), text:'📷 Photo', kind:isNote?'note':'chat', channel:channel, by:myUnit(), photo:data };
      _cmLog=_cmLog||[]; _cmLog.unshift(entry); _cmAddLog('📷 Photo',isNote?'note':'chat',channel,data); _cmRenderMemberChat();
    }; img.src=rd.result; };
    rd.readAsDataURL(f);
  }
  // Chat button pinned to the top of the Open Calls / Dispatch tabs during an active op.
  function _cmSyncCommsButton(){
    // This row (context button + Join Chat) is only for roster members/lead, or staff
    // (admin/dispatcher) who get it automatically regardless of roster — not plain on-duty
    // units who merely happen to have view access.
    var iAmEligible=cmIsMember()||myUnit()===cmLeadUnit()||_cmAutoStaff();
    var on=cmIsActive()&&iAmEligible; var all=_cmCanSeeAllChats();
    var html='';
    if(on){
      var leftBtn='';
      if(cmIsMissing()){
        leftBtn='<button onclick="cmMissingInfo()" style="flex:1;display:flex;align-items:center;justify-content:center;gap:7px;background:linear-gradient(135deg,#7f1d1d,#b91c1c);color:#fff;border:none;border-radius:12px;padding:12px 8px;font-size:13px;font-weight:800;cursor:pointer;box-shadow:0 3px 12px rgba(185,28,28,.3);font-family:inherit;">🔍 '+(cmCanView()?'Info':'Missing Person Info')+'</button>'+(cmCanView()?'<button onclick="openCommandView()" style="flex:1;background:linear-gradient(135deg,#374151,#1f2937);color:#fff;border:none;border-radius:12px;padding:12px 8px;font-size:13px;font-weight:800;cursor:pointer;font-family:inherit;">🗺️ Map</button>':'');
      } else if(cmCanView()){
        leftBtn='<button onclick="openCommandView()" style="flex:1;display:flex;align-items:center;justify-content:center;gap:7px;background:linear-gradient(135deg,#374151,#1f2937);color:#fff;border:none;border-radius:12px;padding:12px 8px;font-size:13px;font-weight:800;cursor:pointer;box-shadow:0 3px 12px rgba(31,41,55,.3);font-family:inherit;">🗺️ Open Map</button>';
      }
      var joinBtn='<button class="cmChatTopBtn" onclick="cmMemberChat()" style="flex:1;display:flex;align-items:center;justify-content:center;gap:7px;background:linear-gradient(135deg,#1e3a5f,#2563eb);color:#fff;border:none;border-radius:12px;padding:12px 8px;font-size:13px;font-weight:800;cursor:pointer;box-shadow:0 3px 12px rgba(37,99,235,.3);font-family:inherit;">💬 Chat</button>';
      html='<div style="display:flex;gap:8px;margin-bottom:12px;">'+leftBtn+joinBtn+'</div>';
      // Command Mode: cards stay normal (no roster strip) — just surface who's in
      // command and who's dispatching, so members know who to contact.
      if(!cmIsMissing()){
        var lead=cmLeadUnit(); var dispatchers=(function(){
          try{ return (_onDutyDispatchUnits()||[]).map(U).filter(function(u){ return u&&u!==lead; }); }catch(e){ return []; }
        })();
        html+='<div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin:-4px 0 12px;font-size:11px;color:#94a3b8;"><span style="font-weight:800;color:#e2e8f0;">🎖️ Command BC-'+lead+'</span>'+(dispatchers.length?('<span>· 📡 Dispatch '+dispatchers.map(function(u){ return 'BC-'+u; }).join(', ')+'</span>'):'')+'</div>';
      }
    }
    ['cmChatMountHome','cmChatMountDispatch'].forEach(function(id){ var el=document.getElementById(id); if(!el) return; el.innerHTML=html; el.style.display=on?'block':'none'; });
  }
  // Read-only subject profile sheet (photo + all details), opened from the Open Calls / Home top button.
  function cmMissingInfo(){
    var p=document.getElementById('cmMissingInfoPanel'); if(p){ p.remove(); return; }
    var s=(_cmState&&_cmState.subject)||{};
    var linked=(STATE.calls||[]).find(function(c){ return c.id===((_cmState&&_cmState.linkedCallId)); });
    var callNo=linked&&linked.callNum?('#'+linked.callNum):'';
    function row(icon,label,val,color){ if(!val) return ''; return '<div style="display:flex;gap:10px;padding:10px 0;border-top:1px solid #f1f5f9;"><span style="font-size:16px;flex-shrink:0;">'+icon+'</span><div style="min-width:0;"><div style="font-size:11px;font-weight:800;color:#94a3b8;text-transform:uppercase;letter-spacing:.04em;">'+label+'</div><div style="font-size:14px;color:'+(color||'#0f172a')+';line-height:1.4;">'+escapeHTML(val)+'</div></div></div>'; }
    var canEdit=(cmAmAdmin()||myUnit()===cmLeadUnit());
    p=document.createElement('div'); p.id='cmMissingInfoPanel'; p.style.cssText='position:fixed;left:0;right:0;bottom:0;max-height:82vh;z-index:9650;background:#fff;border-radius:20px 20px 0 0;box-shadow:0 -8px 30px rgba(0,0,0,.45);display:flex;flex-direction:column;overflow:hidden;';
    p.innerHTML='<div style="flex-shrink:0;display:flex;align-items:center;justify-content:space-between;padding:12px 14px;border-bottom:1px solid #eef2f7;"><div style="font-size:15px;font-weight:800;color:#7f1d1d;">🔍 Missing Person '+callNo+'</div><button onclick="cmMissingInfo()" style="background:#f1f5f9;border:none;border-radius:50%;width:30px;height:30px;font-size:15px;cursor:pointer;color:#64748b;">✕</button></div>'
      +'<div style="flex:1;overflow-y:auto;-webkit-overflow-scrolling:touch;padding:16px;">'
        +'<div style="display:flex;gap:14px;align-items:center;margin-bottom:6px;">'
          +(s.photo?'<img src="'+s.photo+'" onclick="event.stopPropagation();cmPhotoView(this.src,true)" alt="Photo, tap to enlarge" style="cursor:zoom-in;width:88px;height:88px;border-radius:14px;object-fit:cover;flex-shrink:0;border:2px solid #fecaca;"/>':'<div style="width:88px;height:88px;border-radius:14px;background:#f1f5f9;display:flex;align-items:center;justify-content:center;font-size:32px;flex-shrink:0;">👤</div>')
          +'<div style="min-width:0;"><div style="font-size:20px;font-weight:800;color:#0f172a;">'+escapeHTML(s.name||'Unknown')+'</div>'+(s.age?'<div style="font-size:14px;color:#64748b;margin-top:2px;">Age '+escapeHTML(s.age)+'</div>':'')+(s.photo?'<div style="font-size:12px;color:#1d4ed8;font-weight:700;margin-top:4px;">Tap the photo to see it large</div>':'')+'</div>'
        +'</div>'
        +'<div id="cmInfoPics">'+_cmPicRow()+'</div>'
        +row('📍','Last seen',(s.lastSeenAddr||'')+(s.lastSeenTime?(' · '+s.lastSeenTime):''),'#b91c1c')
        +row('👤','Description',s.desc)
        +row('👕','Clothing',s.clothing)
        +row('⚕️','Medical / cognitive',s.medical,'#b91c1c')
        +(!(s.lastSeenAddr||s.desc||s.clothing||s.medical)?'<div style="padding:16px 0;color:#9ca3af;font-size:13px;">No additional details recorded yet.</div>':'')
      +'</div>'
      +(canEdit?'<div style="flex-shrink:0;padding:10px 14px calc(env(safe-area-inset-bottom) + 12px);border-top:1px solid #eef2f7;"><button onclick="cmMissingInfo();cmEditReport();" style="width:100%;background:#f1f5f9;color:#0f172a;border:none;border-radius:10px;padding:12px;font-size:14px;font-weight:800;cursor:pointer;font-family:inherit;">✎ Edit report</button></div>':'');
    document.body.appendChild(p);
  }

  // ── Settings entry points ──────────────────────────────────────────────────
  function _cmSyncSettingsButton(){
    var active=cmIsActive(), t=cmType();
    var cs=document.getElementById('cmSettingsStatus'); if(cs) cs.textContent=(active&&t==='command')?'ACTIVE':'Off';
    var ms=document.getElementById('mpSettingsStatus'); if(ms) ms.textContent=(active&&t==='missing')?'ACTIVE':'Off';
    var co=document.getElementById('cmOpenBtn'); if(co) co.style.display=(cmCanView()&&t==='command')?'block':'none';
    var mo=document.getElementById('mpOpenBtn'); if(mo) mo.style.display=(cmCanView()&&t==='missing')?'block':'none';
    var sc=document.getElementById('settingsMpStart'); if(sc) sc.style.display=(!active&&cmAmSearchSup()&&!cmAmAdmin())?'block':'none';
    // Dispatcher (non-admin) watch card: show only when an op is live and they can view it
    var wc=document.getElementById('settingsCmWatch');
    if(wc){
      var showWatch=active&&cmCanView()&&!cmAmAdmin();
      wc.style.display=showWatch?'block':'none';
      if(showWatch){
        var wt=document.getElementById('cmWatchTitle'); if(wt) wt.textContent=cmIsMissing()?'🔍 Missing Person':'🎖️ Command Mode';
      }
    }
  }
  function openCommandModeAdmin(){ _cmEntry('command'); }
  function openMissingPersonAdmin(){ _cmEntry('missing'); }
  function _cmEntry(type){
    if(cmIsActive()){
      if(cmType()===type){ if(cmCanView()) openCommandView(); else showToast('Active — led by BC-'+cmLeadUnit()); }
      else showToast('A '+(cmIsMissing()?'Missing Person search':'Command night')+' is already running. End it first.');
      return;
    }
    // Missing Person searches: admins and Search Supervisors. Command nights: admins only.
    if(!(cmAmAdmin()||(type==='missing'&&cmAmSearchSup()))){ showToast(type==='missing'?'Admins and Search Supervisors only':'Admins only'); return; }
    _cmStartFlow(type);
  }
  // Right after a Missing Person call is approved: open the search setup already linked
  // to that call, with the last-seen place and notes filled in from the call.
  function cmStartSearchForCall(callId){
    if(cmIsActive()){ showToast('A '+(cmIsMissing()?'Missing Person search':'Command night')+' is already running. End it first.'); return; }
    if(!(cmAmAdmin()||cmAmSearchSup())){ showToast('Admins and Search Supervisors only'); return; }
    var call=(STATE.calls||[]).find(function(c){ return c.id===callId; });
    _cmStartFlow('missing');
    cmSetLinkMode('existing');
    var sel=document.getElementById('cmLinkCall');
    if(sel && call){
      if(![].some.call(sel.options,function(o){ return o.value===callId; })){
        var o=document.createElement('option'); o.value=callId; o.textContent=(call.callNum?('#'+call.callNum+' '):'')+'Missing Person'; sel.appendChild(o);
      }
      sel.value=callId;
    }
    cmFillFromCall(callId);
  }
  // Copy what the dispatcher already wrote on the call, so nobody types it twice. Never overwrites typed text.
  function cmFillFromCall(callId){
    var call=(STATE.calls||[]).find(function(c){ return c.id===callId; });
    function put(id,v){ var e=document.getElementById(id); if(!e) return; if(!e.value||e.value===e.dataset.auto){ e.value=v||''; e.dataset.auto=e.value; } }
    var ad=(call&&call.address)||'', tw=(call&&call.town)||'';
    put('mpLastSeenAddr',(tw && ad.toLowerCase().indexOf(tw.toLowerCase())<0)?[ad,tw].filter(Boolean).join(', '):(ad||tw));
    put('mpDesc',(call&&call.notes)||'');
  }
  function _cmCanStartSearch(){ return cmAmAdmin()||cmAmSearchSup(); }
  function _cmIsMissingCall(c){ return !!c&&/missing/i.test(c.type||''); }
  // Button on a Missing Person call for admins and Search Supervisors.
  function cmSearchBtnHTML(call){
    if(!_cmIsMissingCall(call)||(call.status!=='open'&&call.status!=='active')) return '';
    var st='display:block;width:100%;min-height:50px;margin-top:12px;background:#b91c1c;color:#fff;border:none;border-radius:12px;font-size:15px;font-weight:800;font-family:inherit;cursor:pointer;';
    if(cmIsLinkedMissingCall(call.id)) return cmCanView()?'<button style="'+st+'" onclick="hideModal(\'callDetailModal\');openCommandView()">🗺️ Open search map</button>':'';
    if(cmIsActive()||!_cmCanStartSearch()) return '';
    return '<button style="'+st+'" onclick="hideModal(\'callDetailModal\');cmStartSearchForCall(\''+call.id+'\')">🔍 Start the search</button>';
  }
  // Right after a Missing Person call is approved and sent out.
  function cmOfferSearch(callId){
    var c=(STATE.calls||[]).find(function(x){ return x.id===callId; }); if(!c||cmIsActive()||!_cmCanStartSearch()) return;
    _cmSheet('✅ Call #'+(c.callNum||'')+' was sent out','<div style="font-size:14px;color:#374151;line-height:1.5;margin-bottom:14px;">Start the search now? You will be the lead and see everyone on a map. You can also start it later from the call.</div><button onclick="document.getElementById(\'cmSheet\').remove();cmStartSearchForCall(\''+callId+'\')" style="width:100%;background:#b91c1c;color:#fff;border:none;border-radius:10px;padding:14px;font-weight:800;font-size:15px;cursor:pointer;">🔍 Start the search</button>');
  }

  // ── Start flow: choose call linkage, (missing) subject, members ─────────────
  function _cmStartFlow(type){
    _cmPick={};
    var old=document.getElementById('cmSetup'); if(old) old.remove();
    var openCalls=(STATE.calls||[]).filter(function(c){ return c.status==='open'||c.status==='active'; })
      .sort(function(a,b){ return (type==='missing'?((_cmIsMissingCall(b)?1:0)-(_cmIsMissingCall(a)?1:0)):0)||(b.createdAt||0)-(a.createdAt||0); });
    var members=(STATE.members||[]).slice().sort(function(a,b){ return (parseInt(U(a.unit||a.id))||0)-(parseInt(U(b.unit||b.id))||0); });
    var missing=type==='missing';
    var ov=document.createElement('div'); ov.id='cmSetup';
    ov.style.cssText='position:fixed;inset:0;z-index:10050;background:rgba(0,0,0,.6);display:flex;align-items:center;justify-content:center;padding:14px;';
    ov.onclick=function(e){ if(e.target===ov) ov.remove(); };
    _cmPicked=[]; _cmPicGone=[]; _cmPicBusy=0;
    var subjectHtml = missing ? (
        '<div style="font-size:12px;font-weight:800;color:#7f1d1d;margin:6px 0 8px;text-transform:uppercase;letter-spacing:.04em;">Missing Person</div>'
      + '<div style="display:flex;gap:10px;margin-bottom:10px;">'
      +   _cmPhotoBoxHTML()
      +   '<div style="flex:1;display:flex;flex-direction:column;gap:8px;">'
      +     '<input id="mpName" placeholder="Full name" style="padding:9px 11px;border:1.5px solid #ddd;border-radius:9px;font-size:14px;"/>'
      +     '<input id="mpAge" placeholder="Age" inputmode="numeric" style="padding:9px 11px;border:1.5px solid #ddd;border-radius:9px;font-size:14px;"/>'
      +   '</div>'
      + '</div>'
      + _cmPickedRow
      + '<input id="mpDesc" placeholder="Physical description (height, build, hair)" style="width:100%;padding:9px 11px;border:1.5px solid #ddd;border-radius:9px;font-size:14px;margin-bottom:8px;box-sizing:border-box;"/>'
      + '<input id="mpClothing" placeholder="Clothing last worn" style="width:100%;padding:9px 11px;border:1.5px solid #ddd;border-radius:9px;font-size:14px;margin-bottom:8px;box-sizing:border-box;"/>'
      + '<div style="position:relative;margin-bottom:8px;"><input id="mpLastSeenAddr" placeholder="Last seen — address / place" autocomplete="off" oninput="addrAutoLookup(this,\'\',\'\')" onblur="setTimeout(()=>{var b=document.getElementById(\'mpLastSeenAddrSuggest\');if(b)b.style.display=\'none\';},200)" style="width:100%;padding:9px 11px;border:1.5px solid #ddd;border-radius:9px;font-size:14px;box-sizing:border-box;"/><div id="mpLastSeenAddrSuggest" class="addr-suggest" style="display:none;"></div></div>'
      + '<input id="mpLastSeenTime" placeholder="Last seen — time (e.g. 6:30 PM)" style="width:100%;padding:9px 11px;border:1.5px solid #ddd;border-radius:9px;font-size:14px;margin-bottom:8px;box-sizing:border-box;"/>'
      + '<textarea id="mpMedical" rows="2" placeholder="Medical / cognitive notes (dementia, autism, meds)" style="width:100%;padding:9px 11px;border:1.5px solid #ddd;border-radius:9px;font-size:14px;margin-bottom:6px;box-sizing:border-box;resize:vertical;"></textarea>'
    ) : '';
    ov.innerHTML='<div style="background:#fff;border-radius:18px;max-width:460px;width:100%;max-height:90vh;display:flex;flex-direction:column;overflow:hidden;">'
      +'<div style="padding:16px 18px 12px;border-bottom:1px solid #eee;">'
        +'<div style="font-size:18px;font-weight:800;color:#7f1d1d;">'+(missing?'🔍 Start a Missing Person Search':'🎖️ Start a Command Night')+'</div>'
        +'<div style="font-size:12px;color:#666;margin-top:3px;">You will be the lead. Members you add share their location while the app is open.</div>'
      +'</div>'
      +'<div style="padding:12px 18px;overflow-y:auto;flex:1;">'
        // Call linkage — ask up front
        +'<div style="font-size:12px;font-weight:700;color:#444;margin-bottom:6px;">'+(missing?'Which call is this?':'Calls')+'</div>'
        +'<div style="display:flex;gap:8px;margin-bottom:8px;">'
          +'<button id="cmLinkModeExisting" onclick="cmSetLinkMode(\'existing\')" style="flex:1;padding:10px;border:1.5px solid #1e3a5f;background:#1e3a5f;color:#fff;border-radius:9px;font-size:12px;font-weight:700;cursor:pointer;">'+(missing?'A call we have':'Use the open calls')+'</button>'
          +'<button id="cmLinkModeNew" onclick="cmSetLinkMode(\'new\')" style="flex:1;padding:10px;border:1.5px solid #ccc;background:#fff;color:#333;border-radius:9px;font-size:12px;font-weight:700;cursor:pointer;">'+(missing?'＋ Make a new call':'＋ Add an event call')+'</button>'
        +'</div>'
        +'<div id="cmLinkHint" style="font-size:12px;color:#64748b;margin-bottom:8px;"></div>'
        +'<select id="cmLinkCall" onchange="cmFillFromCall(this.value)" style="width:100%;padding:9px 11px;border:1.5px solid #ddd;border-radius:9px;font-size:14px;margin-bottom:12px;box-sizing:border-box;">'
          +'<option value="">Pick the call…</option>'
          +openCalls.map(function(c){ var tl=_cmCallTypeLabel(c); return '<option value="'+c.id+'">'+(c.callNum?('#'+c.callNum+' '):'')+escapeHTML(tl+' · '+(c.town||''))+'</option>'; }).join('')
        +'</select>'
        +subjectHtml
        +'<div style="font-size:12px;font-weight:700;color:#444;margin:6px 0 8px;">Add members <span id="cmPickCount" style="color:#888;font-weight:600;"></span></div>'
        +'<input id="cmMemberSearch" placeholder="Filter…" oninput="cmFilterSetup(this.value)" style="width:100%;padding:9px 11px;border:1.5px solid #ddd;border-radius:9px;font-size:14px;margin-bottom:8px;box-sizing:border-box;"/>'
        +'<div id="cmMemberPick">'+members.map(function(m){
            var u=U(m.unit||m.id); var nm=((m.firstName||m.name||'')+' '+(m.lastName||'')).trim();
            return '<div class="cmPick" data-u="'+u+'" data-n="'+escapeHTML(nm.toLowerCase())+'" onclick="cmTogglePick(\''+u+'\',this)" style="display:flex;align-items:center;gap:10px;padding:10px 8px;border-bottom:1px solid #f2f2f2;cursor:pointer;border-radius:8px;">'
              +'<span class="cmChk" style="width:20px;height:20px;border-radius:6px;border:2px solid #cbd5e1;display:flex;align-items:center;justify-content:center;font-size:13px;color:#fff;flex-shrink:0;"></span>'
              +'<span style="font-weight:700;color:#1a3a5c;">BC-'+u+'</span>'
              +'<span style="color:#666;font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">'+escapeHTML(nm)+'</span></div>';
          }).join('')+'</div>'
      +'</div>'
      +'<div style="padding:12px 18px 16px;border-top:1px solid #eee;display:flex;gap:10px;">'
        +'<button onclick="document.getElementById(\'cmSetup\').remove()" style="flex:1;padding:13px;background:#f1f1f1;border:none;border-radius:11px;font-size:14px;font-weight:700;cursor:pointer;">Cancel</button>'
        +'<button onclick="cmConfirmStart(\''+type+'\')" style="flex:1.5;padding:13px;background:#b91c1c;color:#fff;border:none;border-radius:11px;font-size:15px;font-weight:800;cursor:pointer;">'+(missing?'Start Search':'Start Command Night')+'</button>'
      +'</div></div>';
    document.body.appendChild(ov);
    _cmStartType=type; cmSetLinkMode(missing&&!openCalls.length?'new':'existing');
    var mc=openCalls.filter(_cmIsMissingCall), sl=document.getElementById('cmLinkCall');
    if(missing&&mc.length===1&&sl){ sl.value=mc[0].id; cmFillFromCall(mc[0].id); }   // only one: it's that one
  }
  var _cmStartType='command';
  var _cmLinkMode='existing';
  function cmSetLinkMode(mode){
    _cmLinkMode=mode;
    var ex=document.getElementById('cmLinkModeExisting'), nw=document.getElementById('cmLinkModeNew'), sel=document.getElementById('cmLinkCall');
    if(ex&&nw){
      var on='1.5px solid #1e3a5f',onbg='#1e3a5f',onc='#fff',off='1.5px solid #ccc',offbg='#fff',offc='#333';
      ex.style.border=mode==='existing'?on:off; ex.style.background=mode==='existing'?onbg:offbg; ex.style.color=mode==='existing'?onc:offc;
      nw.style.border=mode==='new'?on:off; nw.style.background=mode==='new'?onbg:offbg; nw.style.color=mode==='new'?onc:offc;
    }
    var missing=_cmStartType==='missing', hint=document.getElementById('cmLinkHint');
    if(sel) sel.style.display=(mode==='existing'&&missing)?'block':'none';
    if(hint) hint.textContent=mode==='new'?'Makes a new call and alerts all members.':(missing?'The address and notes fill in from the call.':'Every open call shows up on its own, and so do new ones.');
  }
  // Photos waiting in the Start / Edit window: [{src, id?, main?}], first one is the main photo.
  var _cmPicked=[], _cmPicGone=[];
  function _cmShrink(f,cb){
    var rd=new FileReader(); rd.onerror=function(){ cb(''); };
    rd.onload=function(){ var img=new Image(); img.onerror=function(){ cb(''); };
      img.onload=function(){
        var sc=Math.min(1,1000/Math.max(img.width,img.height)), cv=document.createElement('canvas'); cv.width=Math.round(img.width*sc); cv.height=Math.round(img.height*sc);
        cv.getContext('2d').drawImage(img,0,0,cv.width,cv.height);
        var d=cv.toDataURL('image/jpeg',0.72); if(d.length>350000) d=cv.toDataURL('image/jpeg',0.5); cb(d);
      }; img.src=rd.result; };
    rd.readAsDataURL(f);
  }
  function cmPhotoPick(ev){
    var fs=[].slice.call((ev&&ev.target&&ev.target.files)||[]), room=CM_MAX_PICS-_cmPicked.length; if(ev&&ev.target) ev.target.value='';
    if(!fs.length) return; if(fs.length>room){ showToast('Up to '+CM_MAX_PICS+' photos'); fs=fs.slice(0,Math.max(0,room)); }
    var into=_cmPicked; _cmPicBusy+=fs.length;
    (function next(){ var f=fs.shift(); if(!f) return; _cmShrink(f,function(d){ _cmPicBusy--; if(d) into.push({src:d}); else showToast('⚠️ Could not read a photo'); if(into===_cmPicked) _cmDrawPicked(); next(); }); })();
  }
  var _cmPicBusy=0;
  function cmPicRemove(i){ var p=_cmPicked.splice(i,1)[0]; if(p&&p.id) _cmPicGone.push(p.id); _cmDrawPicked(); }
  function _cmDrawPicked(){
    var el=document.getElementById('mpPicked'); if(!el) return;
    el.style.display=_cmPicked.length?'flex':'none';
    el.innerHTML=_cmPicked.map(function(p,i){ return '<div style="position:relative;flex-shrink:0;"><img src="'+p.src+'" alt="Photo '+(i+1)+'" style="width:72px;height:72px;border-radius:10px;object-fit:cover;display:block;border:2px solid '+(i?'#e2e8f0':'#b91c1c')+';"/>'+(i?'':'<span style="position:absolute;left:0;right:0;bottom:0;background:#b91c1c;color:#fff;font-size:10px;font-weight:800;text-align:center;border-radius:0 0 8px 8px;">Main</span>')
      +'<button type="button" onclick="cmPicRemove('+i+')" aria-label="Remove photo '+(i+1)+'" style="position:absolute;top:-8px;right:-8px;width:28px;height:28px;border-radius:50%;border:2px solid #fff;background:#0f172a;color:#fff;font-size:13px;font-weight:800;cursor:pointer;padding:0;line-height:1;">✕</button></div>'; }).join('');
  }
  function _cmPhotoBoxHTML(){
    return '<label style="width:78px;height:78px;border-radius:12px;background:#f1f5f9;border:1.5px dashed #94a3b8;display:flex;flex-direction:column;align-items:center;justify-content:center;font-size:12px;font-weight:700;color:#475569;text-align:center;cursor:pointer;flex-shrink:0;"><span style="font-size:20px;line-height:1.1;">＋</span>Photos<input id="mpPhoto" type="file" accept="image/*" multiple onchange="cmPhotoPick(event)" style="display:none;"/></label>';
  }
  var _cmPickedRow='<div id="mpPicked" style="display:none;gap:12px;overflow-x:auto;padding:12px 8px 4px 0;"></div>';
  // Save the extra photos (all but the main one) as their own records.
  function _cmSaveExtraPics(list){
    var t=Date.now();
    list.slice(1).forEach(function(p,i){ if(p.id) return; db().collection('commandLog').add({ at:t+i, text:'📷 Photo', kind:'photo', channel:'photo', by:myUnit(), photo:p.src }).catch(function(e){ console.warn('[command] photo',e); showToast('⚠️ A photo was not saved. Add it again in Edit report'); }); });
  }
  function cmTogglePick(u,el){
    if(_cmPick[u]){ delete _cmPick[u]; } else { _cmPick[u]=true; }
    var on=!!_cmPick[u];
    if(el){ el.style.background=on?'#eef6ff':'transparent'; var chk=el.querySelector('.cmChk'); if(chk){ chk.style.background=on?'#1e3a5f':'#fff'; chk.style.borderColor=on?'#1e3a5f':'#cbd5e1'; chk.textContent=on?'✓':''; } }
    var c=document.getElementById('cmPickCount'); if(c){ var n=Object.keys(_cmPick).length; c.textContent=n?('· '+n+' selected'):''; }
  }  function cmFilterSetup(q){ q=(q||'').toLowerCase().trim(); document.querySelectorAll('#cmMemberPick .cmPick').forEach(function(el){ var hit=!q||el.dataset.u.indexOf(q)>=0||(el.dataset.n||'').indexOf(q)>=0; el.style.display=hit?'flex':'none'; }); }

  function cmConfirmStart(type){
    if(type==='missing'&&_cmPicBusy>0){ showToast('Photos are still loading. Try again in a second'); return; }
    if(type==='missing'&&_cmLinkMode==='existing'&&!val('cmLinkCall')){ showToast('Pick the call first, or tap Make a new call'); return; }
    var mem=(STATE.members||[]);
    var members=Object.keys(_cmPick).map(function(u){ var m=mem.find(function(x){ return U(x.unit||x.id)===u; }); return { unit:u, name:m?((m.firstName||m.name||'')+' '+(m.lastName||'')).trim():'' }; });
    var me=myUnit();
    // Auto-add the leader + every on-duty dispatcher to the roster at start.
    var seen={}; members.forEach(function(m){ seen[U(m.unit)]=1; });
    function addAuto(u){ u=U(u); if(!u||seen[u]) return; seen[u]=1; var m=mem.find(function(x){ return U(x.unit||x.id)===u; }); members.push({ unit:u, name:m?((m.firstName||m.name||'')+' '+(m.lastName||'')).trim():'' }); }
    addAuto(me);
    try{ (_onDutyDispatchUnits()||[]).forEach(addAuto); }catch(e){}
    var payload={ active:true, type:type, startedBy:me, startedByName:(SESSION&&SESSION.name)||'', leadUnit:me, leadName:(SESSION&&SESSION.name)||'', startedAt:Date.now(), members:members, sectors:[], grid:[], linkedCallId:null, subject:null, endedAt:null };
    if(type==='missing'){
      payload.subject={
        name:(val('mpName')||'Unknown'), age:val('mpAge'), photo:(_cmPicked[0]&&_cmPicked[0].src)||'',
        desc:val('mpDesc'), clothing:val('mpClothing'),
        lastSeenAddr:val('mpLastSeenAddr'), lastSeenTime:val('mpLastSeenTime'), medical:val('mpMedical'),
        lastSeenLat:null, lastSeenLng:null
      };
    }
    var pics=_cmPicked.slice();
    var finish=function(){
      db().collection('config').doc('commandMode').set(payload).then(function(){
        _cmAddLog((type==='missing'?'🔍 Missing Person search':'🎖️ Command night')+' started by BC-'+me+(members.length?(' · '+members.length+' members'):''),'start');
        var s=document.getElementById('cmSetup'); if(s) s.remove();
        if(type==='missing') _cmSaveExtraPics(pics);
        showToast(type==='missing'?'🔍 Search started':'🎖️ Command night started');
        // geocode last-seen → pin + grid
        if(type==='missing'&&payload.subject.lastSeenAddr){ _cmGeocodeLastSeen(payload.subject.lastSeenAddr); }
        setTimeout(openCommandView,300);
      }).catch(function(e){ showToast('Could not start'); console.warn(e); });
    };
    // Call linkage
    if(_cmLinkMode==='existing'){
      payload.linkedCallId=type==='missing'?(val('cmLinkCall')||null):null;
      // Everyone already approved on the call is on the search too
      if(type==='missing'){ var lc=(STATE.calls||[]).find(function(c){ return c.id===payload.linkedCallId; }); ((lc&&lc.responders)||[]).forEach(function(r){ if(!r.virtual&&!(typeof _isInterstateUnit==='function'&&_isInterstateUnit(r.unit))) addAuto(r.unit); }); }
      finish();
    } else {
      _cmCreateNewCall(type,payload.subject).then(function(id){ payload.linkedCallId=id||null; finish(); }).catch(function(){ finish(); });
    }
  }
  function val(id){ var el=document.getElementById(id); return el?(el.value||'').trim():''; }

  // Create a lightweight dispatch call so the op shows in the normal call list too.
  function _cmCreateNewCall(type,subject){
    return new Promise(function(resolve){
      try{
        var addr=subject?subject.lastSeenAddr:'';
        var call={ id:(type==='missing'?'mp_':'cmd_')+Date.now(), type:(type==='missing'?'other:Missing Person':'other:Command Event'),
          address:addr||'', town:'', caller:subject?subject.name:'', phone:'', notes:subject?('Last seen: '+(subject.lastSeenTime||'')+(subject.medical?(' · '+subject.medical):'')):'',
          status:'open', priority:'urgent', createdAt:Date.now(), createdBy:myUnit(), responders:[], pendingResponders:[] };
        var writeIt=function(){
          try{ STATE.calls=STATE.calls||[]; STATE.calls.unshift(call); if(typeof save==='function') save(); if(typeof renderCalls==='function') renderCalls(); }catch(e){}
          try{ db().collection('calls').doc(String(call.id)).set(call); }catch(e){}
          // URGENT broadcast — a command/missing-person op is a real call; notify everyone.
          try{
            var _t=(type==='missing'?'🔍 Missing Person':'🎖️ Command Event');
            var _loc=call.town?(call.address?(call.address+', '+call.town):call.town):(call.address||'');
            var _body=(type==='missing'
              ? ([subject&&subject.name?subject.name:'', _loc?('Last seen '+_loc):''].filter(Boolean).join(' · ')||'Open the app for details')
              : (_loc||'Open the app for details'));
            setTimeout(function(){ try{ sendPush({ target:'all', title:'🚨 '+(type==='missing'?'Missing Person search started':'Command event started')+(call.callNum?(' · Call #'+call.callNum):''), body:_body, url:'/cobc-dispatch/', callId:call.id, urgent:'true' }); }catch(e){} }, 200);
          }catch(e){}
          resolve(call.id);
        };
        if(typeof _nextCallNumAtomic==='function'){ _nextCallNumAtomic().then(function(n){ call.callNum=n; writeIt(); }).catch(writeIt); }
        else writeIt();
      }catch(e){ resolve(null); }
    });
  }

  function _cmGeocodeLastSeen(addr){
    try{
      geocodeCallAddress({address:addr,town:''}).then(function(g){
        if(!g) return;
        var sub=(_cmState&&_cmState.subject)||{}; sub.lastSeenLat=g.lat; sub.lastSeenLng=g.lng;
        var grid=_cmBuildGrid(g.lat,g.lng);
        db().collection('config').doc('commandMode').update({ subject:sub, grid:grid }).catch(function(){});
        _cmAddLog('📍 Last seen located — search grid generated','grid');
      });
    }catch(e){}
  }
  // Command drags the ★ pin (e.g. a park with no street address) → persist + regrid.
  function _cmMoveLastSeen(lat,lng){
    var sub=Object.assign({}, (_cmState&&_cmState.subject)||{});
    sub.lastSeenLat=lat; sub.lastSeenLng=lng;
    var grid=_cmBuildGrid(lat,lng);
    db().collection('config').doc('commandMode').update({ subject:sub, grid:grid }).catch(function(){});
    _cmAddLog('📍 Last-seen pin moved by BC-'+myUnit()+' — grid updated','grid');
    showToast('📍 Last-seen pin moved');
  }
  // 3×3 grid of ~0.4mi lettered cells around the last-seen point.
  function _cmBuildGrid(lat,lng){
    var cellMi=0.4, dLat=cellMi/69, dLng=cellMi/(69*Math.cos(lat*Math.PI/180));
    var letters='ABCDEFGHI', out=[], i=0;
    for(var r=1;r>=-1;r--){ for(var c=-1;c<=1;c++){
      out.push({ id:'g'+i, label:letters[i], lat:lat+r*dLat, lng:lng+c*dLng,
        n:lat+(r+0.5)*dLat, s:lat+(r-0.5)*dLat, e:lng+(c+0.5)*dLng, w:lng+(c-0.5)*dLng });
      i++;
    }}
    return out;
  }

  // ── Incident log ────────────────────────────────────────────────────────────
  function _cmAddLog(text,kind,channel,photo){ try{ var doc={ at:Date.now(), text:String(text||''), kind:kind||'note', channel:channel||'note', by:myUnit() }; if(photo) doc.photo=photo; db().collection('commandLog').add(doc).catch(function(){}); }catch(e){} }
  function _cmBoldCalls(s){ return String(s==null?'':s).replace(/#(\d+)/g,'<b>#$1</b>'); }
  var _cmChatTab='dispatch';
  function cmChatTab(t){ _cmChatTab=t; cmAddNote(); }
  function cmAddNote(){
    var defs=[{k:'dispatch',label:'💬 Dispatch'},{k:'members',label:'👥 Members'},{k:'note',label:'📝 Notes'}];
    var tabs=defs.map(function(d){ var on=_cmChatTab===d.k; return '<button onclick="cmChatTab(\''+d.k+'\')" style="flex:1;padding:9px 6px;border:none;border-radius:9px;font-family:inherit;font-size:12px;font-weight:800;cursor:pointer;background:'+(on?'#1e3a5f':'#f1f5f9')+';color:'+(on?'#fff':'#64748b')+';">'+d.label+'</button>'; }).join('');
    var msgs=(_cmLog||[]).filter(function(e){ return (e.channel||'note')===_cmChatTab; }).slice().reverse();
    var list=msgs.map(function(e){ var t=new Date(e.at||0).toLocaleTimeString('en-US',{hour:'numeric',minute:'2-digit'}); var mine=U(e.by)===myUnit(); return '<div style="display:flex;flex-direction:column;align-items:'+(mine?'flex-end':'flex-start')+';margin-bottom:8px;"><div style="max-width:82%;background:'+(mine?'#dbeafe':'#f1f5f9')+';color:#0f172a;border-radius:12px;padding:8px 11px;font-size:13px;line-height:1.4;">'+_cmBoldCalls(escapeHTML(e.text||''))+'</div><div style="font-size:10px;color:#94a3b8;margin-top:2px;">'+(e.by?'BC-'+U(e.by)+' · ':'')+t+'</div></div>'; }).join('')||'<div style="padding:16px;color:#9ca3af;font-size:13px;text-align:center;">'+(_cmChatTab==='note'?'No notes yet.':'No messages yet.')+'</div>';
    var isNote=_cmChatTab==='note';
    var body='<div style="display:flex;gap:6px;margin-bottom:12px;">'+tabs+'</div>'
      +'<div id="cmChatList" style="height:44vh;overflow-y:auto;-webkit-overflow-scrolling:touch;background:#fff;border:1px solid #eef2f7;border-radius:12px;padding:10px;margin-bottom:10px;">'+list+'</div>'
      +'<div style="display:flex;gap:8px;"><input id="cmChatInput" placeholder="'+(isNote?'Add a note…':'Message '+(_cmChatTab==='dispatch'?'dispatch':'members')+'…')+'" onkeydown="if(event.key===\'Enter\')cmChatSend()" style="flex:1;padding:12px;border:1.5px solid #ddd;border-radius:10px;font-size:14px;box-sizing:border-box;"/><button onclick="cmChatSend()" style="background:#1e3a5f;color:#fff;border:none;border-radius:10px;padding:0 18px;font-weight:800;font-size:14px;cursor:pointer;">'+(isNote?'Add':'Send')+'</button></div>';
    _cmSheet(cmIsMissing()?'💬 Search chat':'💬 Command chat', body); _cmClearPulse('cmChatBtn');
    setTimeout(function(){ var l=document.getElementById('cmChatList'); if(l) l.scrollTop=l.scrollHeight; var i=document.getElementById('cmChatInput'); if(i) i.focus(); },30);
  }
  function cmChatSend(){ var i=document.getElementById('cmChatInput'); if(!i) return; var t=(i.value||'').trim(); if(!t) return; var entry={ at:Date.now(), text:t, kind:_cmChatTab==='note'?'note':'chat', channel:_cmChatTab, by:myUnit() }; _cmLog=_cmLog||[]; _cmLog.unshift(entry); _cmAddLog(t,entry.kind,_cmChatTab); i.value=''; cmAddNote(); }
  function cmPromptNote(){ _cmChatTab='note'; cmAddNote(); }
  // Detect newly-arrived chat/notes and alert: animate the Chat/Note buttons in the
  // command view + drop a banner. Routing: members-chat → everyone; dispatch-chat →
  // dispatch/admin only (never members); notes → Note button only.
  var _cmCommsSeen=0, _cmCommsInit=false;
  function _cmIsDispatchOrAdmin(){ try{ var r=(SESSION&&SESSION.role||'').toLowerCase(); return r==='dispatch'||r==='admin'; }catch(e){ return false; } }
  function _cmDetectNewComms(){
    var comms=(_cmLog||[]).filter(function(e){ return e.channel==='dispatch'||e.channel==='members'||e.kind==='note'||e.channel==='note'; });
    var newest=comms.reduce(function(mx,e){ return Math.max(mx,e.at||0); },0);
    if(!_cmCommsInit){ _cmCommsInit=true; _cmCommsSeen=newest; return; }
    if(newest<=_cmCommsSeen) return;
    var fresh=comms.filter(function(e){ return (e.at||0)>_cmCommsSeen && U(e.by)!==myUnit(); });
    _cmCommsSeen=newest;
    if(!fresh.length) return;
    var hasDispatch=fresh.some(function(e){ return e.channel==='dispatch'; });
    var hasMembers=fresh.some(function(e){ return e.channel==='members'; });
    var hasNote=fresh.some(function(e){ return e.kind==='note'||e.channel==='note'; });
    // Animate command-view buttons
    if(hasDispatch||hasMembers||hasNote) _cmPulse('cmChatBtn');
    if(hasDispatch||hasMembers||hasNote){ document.querySelectorAll('.cmChatTopBtn').forEach(function(b){ b.classList.add('cmCommsPulse'); }); }
    // Animate the member banner's Join Chat button + drop a banner alert
    var last=fresh[fresh.length-1];
    if(hasMembers){ _cmCommsBanner('💬 New member chat', 'BC-'+U(last.by)+': '+(last.text||''), 'members'); _cmPulse('cmBannerChatBtn'); }
    if(hasDispatch && _cmIsDispatchOrAdmin()){ _cmCommsBanner('💬 Dispatch chat', 'BC-'+U(last.by)+': '+(last.text||''), 'dispatch'); _cmPulse('cmBannerChatBtn'); }
  }
  function _cmPulse(id){ var el=document.getElementById(id); if(!el) return; el.classList.add('cmCommsPulse'); }
  function _cmClearPulse(id){ var el=document.getElementById(id); if(el) el.classList.remove('cmCommsPulse'); }
  function _cmCommsBanner(title,body,tab){
    // Members only get member-chat banners; dispatch/admin get both (dispatch filtered above)
    if(tab==='dispatch' && !_cmIsDispatchOrAdmin()) return;
    var b=document.getElementById('cmCommsBanner'); if(b) b.remove();
    b=document.createElement('div'); b.id='cmCommsBanner';
    b.style.cssText='position:fixed;left:12px;right:12px;top:calc(env(safe-area-inset-top) + 10px);z-index:10000;background:linear-gradient(135deg,#1d4ed8,#3b82f6);color:#fff;border-radius:14px;padding:12px 14px;box-shadow:0 8px 26px rgba(0,0,0,.35);display:flex;align-items:center;gap:11px;cursor:pointer;animation:cmSlideDown .25s ease;';
    b.innerHTML='<span style="font-size:20px;flex-shrink:0;">💬</span><div style="flex:1;min-width:0;"><div style="font-size:13px;font-weight:800;">'+escapeHTML(title)+'</div><div style="font-size:12px;opacity:.9;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">'+escapeHTML(body)+'</div></div>';
    b.onclick=function(){ b.remove(); try{ if(document.getElementById('cmOverlay')) cmOpenChat(tab); else if(typeof cmMemberChat==='function') cmMemberChat(); }catch(e){} };
    document.body.appendChild(b);
    setTimeout(function(){ if(b&&b.parentNode) b.remove(); },6000);
  }
  function cmOpenChat(tab){ var m=document.getElementById('cmSheet'); if(m) m.remove(); _cmChatTab=tab; cmAddNote(); }
  function cmChatMenu(){ function opt(k,label,bg){ return '<button onclick="cmOpenChat(\''+k+'\')" style="width:100%;background:'+bg+';color:#fff;border:none;border-radius:12px;padding:15px;font-weight:800;font-size:15px;cursor:pointer;text-align:left;margin-bottom:10px;">'+label+'</button>'; } _cmSheet('💬 Open Chat', opt('dispatch','💬 Dispatch chat','#1e3a5f')+opt('members','👥 Members chat','#0e7490')+opt('note','📝 Notes / log','#374151')); }

  // ── Full-screen view ──────────────────────────────────────────────────────────
  function openCommandView(){
    if(!cmCanView()){ showToast('Not available'); return; }
    var old=document.getElementById('cmOverlay'); if(old) old.remove();
    var canEnd=(myUnit()===cmLeadUnit())||cmAmAdmin();
    var missing=cmIsMissing();
    var ov=document.createElement('div'); ov.id='cmOverlay';
    ov.style.cssText='position:fixed;inset:0;z-index:9700;background:#0f172a;display:flex;flex-direction:column;';
    ov.innerHTML=''
      +'<div style="flex-shrink:0;background:#0b1220;color:#fff;padding:calc(8px + env(safe-area-inset-top)) 12px 8px;display:flex;align-items:center;gap:12px;border-bottom:1px solid rgba(255,255,255,.1);">'
        +'<div style="display:flex;align-items:center;gap:9px;min-width:0;flex-shrink:0;"><span style="font-size:18px;">'+(missing?'🔍':'🎖️')+'</span><div style="min-width:0;"><div style="font-size:15px;font-weight:800;white-space:nowrap;">'+(missing?'Missing Person Search':'Command Center')+'</div><div style="font-size:11px;color:#94a3b8;white-space:nowrap;">Lead: BC-'+cmLeadUnit()+'</div></div></div>'
                +'<div style="display:flex;gap:8px;flex-shrink:0;margin-left:auto;">'
          +(((cmAmAdmin()||myUnit()===cmLeadUnit()))?'<button onclick="cmEndNight()" style="background:#7f1d1d;color:#fff;border:none;border-radius:10px;padding:8px 16px;min-height:38px;font-size:13px;font-weight:800;cursor:pointer;">End</button>':'')
          +'<button onclick="closeCommandView()" style="background:rgba(255,255,255,.14);color:#fff;border:none;border-radius:10px;padding:8px 14px;min-height:38px;font-size:16px;font-weight:800;cursor:pointer;">✕</button>'
        +'</div>'
      +'</div>'
      +'<div id="cmStats"></div>'
      +'<div id="cmBody" style="flex:1;display:flex;min-height:0;">'
        +'<div id="cmLeftCol" style="width:44%;max-width:360px;min-width:150px;flex-shrink:0;display:flex;flex-direction:column;min-height:0;overflow:hidden;-webkit-overflow-scrolling:touch;border-right:1px solid rgba(255,255,255,.08);">'
          +'<div id="cmPend" style="flex-shrink:0;max-height:40%;overflow-y:auto;background:#0e1424;"></div>'
          +'<div id="cmCallsPanel" style="flex:1 1 58%;min-height:160px;background:#0e1424;color:#e5e7eb;display:flex;flex-direction:column;overflow:hidden;"></div>'
          +'<div id="cmSidebar" style="flex:1 1 42%;min-height:120px;background:#111827;color:#e5e7eb;display:flex;flex-direction:column;overflow:hidden;border-top:2px solid rgba(255,255,255,.1);"></div>'
          +'<div id="cmActions"></div>'
        +'</div>'
        +'<div id="cmMapWrap" style="flex:1;position:relative;min-width:0;"><div id="cmMap" style="position:absolute;inset:0;"></div>'
          +'<button onclick="cmToggleMapExpand()" id="cmMapExpandBtn" title="Expand map" style="position:absolute;top:10px;right:10px;z-index:6;background:rgba(11,18,32,.9);color:#fff;border:1px solid rgba(255,255,255,.25);border-radius:9px;width:40px;height:40px;font-size:17px;cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.4);">⤢</button>'
          +(missing&&!(cmIsViewer()&&!canEnd)?'<div style="position:absolute;top:10px;left:10px;z-index:6;display:flex;gap:6px;"><button onclick="cmToggleDraw()" id="cmDrawBtn" class="cmMapBtn">✏️ Draw</button><button onclick="cmToggleErase()" id="cmEraseBtn" class="cmMapBtn">🧹 Erase</button></div>':'')
          +'<div class="cmLegend">'
            +(missing?'<span><i style="background:#22c55e;"></i>Searching</span>':'<span><i style="background:#22c55e;"></i>On a call</span><span><i style="background:#22d3ee;"></i>Free</span>')
            +'<span><i style="background:#3b82f6;"></i>Lead</span><span><i style="background:#9ca3af;"></i>No signal</span>'+(missing?'':'<span><i style="background:#ef4444;"></i>Call</span>')
          +'</div>'
        +'</div>'
      +'</div>';
    document.body.appendChild(ov);
    _cmInjectStyle(); _cmBuildCallsPanel(); _cmBuildActions(); _cmBuildSidebar(); _cmBuildStats();
    _cmSeenStatus={}; _cmClosedHandled={}; (STATE.calls||[]).forEach(function(c){ _cmSeenStatus[c.id]=c.status; });
    if(_cmTick) clearInterval(_cmTick);
    _cmTick=setInterval(function(){ if(document.getElementById('cmOverlay')){ _cmDetectCompletions(); if(!cmIsMissing()){ _cmBuildStats(); _cmRenderCallRows(); } else { _cmBuildStats(); _cmRenderMissingCard(); } } else { clearInterval(_cmTick); _cmTick=null; } }, 4000);
    loadGoogleMapsAPI().then(_cmInitMap).catch(function(){ _cmMapFallback(); });
  }
  function cmToggleMapExpand(){
    var w=document.getElementById('cmMapWrap'); if(!w) return;
    var on=w.getAttribute('data-expanded')==='1';
    var btn=document.getElementById('cmMapExpandBtn');
    if(on){
      w.style.cssText='flex:1;position:relative;min-width:0;'; w.removeAttribute('data-expanded');
      if(btn){ btn.textContent='⤢'; btn.title='Expand map'; btn.style.top='10px'; btn.style.zIndex='6'; btn.style.background='rgba(11,18,32,.9)'; btn.style.width='40px'; btn.style.height='40px'; btn.style.fontSize='17px'; }
    } else {
      w.style.cssText='position:fixed;inset:0;width:100vw;height:100vh;z-index:9999;min-width:0;'; w.setAttribute('data-expanded','1');
      if(btn){ btn.textContent='✕'; btn.title='Exit full screen'; btn.style.top='calc(10px + env(safe-area-inset-top))'; btn.style.zIndex='10001'; btn.style.background='#dc2626'; btn.style.width='46px'; btn.style.height='46px'; btn.style.fontSize='20px'; }
    }
    try{ if(_cmMap&&_cmMap._isGoogle){ setTimeout(function(){ google.maps.event.trigger(_cmMap,'resize'); },60); } }catch(e){}
  }
  // The Google map is built ONCE per app session and reused every time the view reopens.
  // (Each new google.maps.Map counts as a paid "map load"; rebuilding it on every open made a
  // big search burn through the daily limit.) On close we take every pin/line off it and keep it.
  var _cmMapKeep=null, _cmMapKeepDiv=null;
  function _cmClearOverlays(){
    function off(o){ try{ if(o&&o.setMap) o.setMap(null); }catch(e){} }
    [_cmMarkers,_cmCallMarkers,_cmSectorMarkers,_cmTrails,_cmDrawObjs].forEach(function(d){ for(var k in (d||{})) off(d[k]); });
    for(var k in (_cmGridShapes||{})){ var g=_cmGridShapes[k]; off(g&&g.rect); off(g&&g.lbl); }
    off(_cmLastSeenMk); if(_cmCurDraw) off(_cmCurDraw.poly);
  }
  function closeCommandView(){ if(_cmDrawMode!=='off'){ _cmDrawMode='off'; try{ if(_cmMap&&_cmMap._isGoogle) _cmMap.setOptions({draggable:true,gestureHandling:'auto'}); }catch(e){} } if(_cmTick){ clearInterval(_cmTick); _cmTick=null; }
    if(_cmMap&&_cmMap._isGoogle){ _cmClearOverlays(); _cmMapKeep=_cmMap; _cmMapKeepDiv=_cmMap.getDiv(); try{ if(_cmMapKeepDiv.parentNode) _cmMapKeepDiv.parentNode.removeChild(_cmMapKeepDiv); }catch(e){} }
    var o=document.getElementById('cmOverlay'); if(o) o.remove(); _cmMap=null; _cmMarkers={}; _cmCallMarkers={}; _cmSectorMarkers={}; _cmDrawObjs={}; _cmCurDraw=null; _cmRenderBanner(); _cmGridShapes={}; _cmTrails={}; _cmLastSeenMk=null; _cmSelCall=null; }

  // ── Responsive EOC layout: style + view toggle (Calls / Map / Roster on narrow) ──
  function _cmInjectStyle(){
    if(document.getElementById('cmRespStyle')) return;
    var s=document.createElement('style'); s.id='cmRespStyle';
    s.textContent='#cmOverlay #cmStats{flex-shrink:0;display:flex;gap:6px;padding:7px 10px;background:#0b1220;border-bottom:1px solid rgba(255,255,255,.1);}'
      +'#cmOverlay .cmStat{flex:1 1 0;min-width:0;background:rgba(255,255,255,.05);border:1px solid rgba(255,255,255,.08);border-radius:9px;padding:5px 4px;text-align:center;}'
      +'#cmOverlay .cmMapBtn{background:rgba(11,18,32,.9);color:#fff;border:1px solid rgba(255,255,255,.25);border-radius:9px;height:40px;padding:0 12px;font-size:12px;font-weight:800;cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.4);}'
      +'#cmOverlay .cmLegend{position:absolute;left:10px;bottom:10px;z-index:5;background:rgba(11,18,32,.85);color:#e5e7eb;border-radius:9px;padding:5px 9px;font-size:10.5px;font-weight:700;display:flex;gap:9px;pointer-events:none;}'
      +'#cmOverlay .cmLegend span{display:inline-flex;align-items:center;gap:4px;white-space:nowrap;}#cmOverlay .cmLegend i{width:8px;height:8px;border-radius:50%;display:inline-block;}'
      +'#cmOverlay #cmActions{flex-shrink:0;display:flex;gap:6px;padding:8px 10px;background:#0b1220;border-top:1px solid rgba(255,255,255,.14);}#cmOverlay #cmActions:empty{display:none;}'
      +'#cmOverlay #cmActions button{flex:1 1 0;min-width:0;border:none;border-radius:10px;color:#fff;padding:7px 2px 6px;font-size:11px;font-weight:800;cursor:pointer;white-space:nowrap;}#cmOverlay #cmActions button span{display:block;font-size:16px;line-height:20px;}'
      +'#cmOverlay .cmSec{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:10px 12px 4px;font-size:11px;font-weight:800;color:#94a3b8;text-transform:uppercase;letter-spacing:.05em;}'
      +'#cmOverlay .cmLink{background:none;border:none;color:#7dd3fc;font-size:12px;font-weight:800;padding:4px 0;cursor:pointer;text-transform:none;letter-spacing:0;}'
      +'#cmOverlay .cmStat .n{font-size:15px;font-weight:800;line-height:1;font-family:"DM Mono",monospace;}'
      +'#cmOverlay .cmStat .l{font-size:9.5px;font-weight:700;color:#94a3b8;text-transform:uppercase;letter-spacing:.04em;margin-top:3px;white-space:nowrap;}'
      +'#cmOverlay .cmCallRow{cursor:pointer;padding:10px 12px;border-bottom:1px solid rgba(255,255,255,.06);}'
      +'#cmOverlay .cmCallRow:hover{background:rgba(255,255,255,.04);}'
      +'#cmOverlay .cmCallRow.sel{background:rgba(59,130,246,.14);box-shadow:inset 3px 0 0 #3b82f6;}'
      +'#cmOverlay .cmChipF{padding:5px 11px;border-radius:20px;font-size:11px;font-weight:700;border:1px solid rgba(255,255,255,.14);background:transparent;color:#94a3b8;cursor:pointer;white-space:nowrap;}'
      +'#cmOverlay .cmChipF.on{background:#1e3a5f;border-color:#1e3a5f;color:#fff;}'
      +'#cmCallRows{padding:8px 8px 2px;}'
      +'#cmCallRows .call-card{background:linear-gradient(135deg,rgba(212,169,58,.22),rgba(20,16,8,.6));border:1px solid rgba(255,255,255,.14);border-left:4px solid #f59e0b;border-radius:16px;overflow:hidden;margin-bottom:10px;box-shadow:0 2px 10px rgba(0,0,0,.3);}'
      +'#cmCallRows .call-card.active{background:linear-gradient(135deg,rgba(34,197,94,.5),rgba(8,30,16,.66));border-color:rgba(74,222,128,.5);}'
      +'#cmCallRows .call-card.urgent{background:linear-gradient(135deg,rgba(220,38,38,.72),rgba(120,10,10,.6) 55%,rgba(8,4,4,.78));border:2px solid rgba(248,113,113,.7);}'
      +'#cmCallRows .call-card.sel{outline:2px solid #3b82f6;outline-offset:-2px;}'
      +'#cmCallRows .call-card-addr{color:#fff!important;text-shadow:0 1px 3px rgba(0,0,0,.5);font-size:15px!important;}'
      +'#cmCallRows .call-card-corner{color:rgba(255,255,255,.85)!important;padding:0 13px 8px;}'
      +'#cmCallRows .call-card.active .call-card-type,#cmCallRows .call-card.urgent .call-card-type{color:#fff!important;}'
      +'@media (max-width:600px){'
        +'#cmOverlay #cmBody{flex-direction:column;overflow-y:auto;-webkit-overflow-scrolling:touch;padding-bottom:calc(66px + env(safe-area-inset-bottom));}'
        +'#cmOverlay #cmActions{position:fixed;left:0;right:0;bottom:0;z-index:7;padding-bottom:calc(8px + env(safe-area-inset-bottom));}'
        +'#cmOverlay #cmMapWrap{order:1;flex:none;height:38vh;min-height:220px;}'
        +'#cmOverlay #cmLeftCol{order:2;width:100%!important;max-width:none!important;min-width:0!important;flex:none!important;overflow:visible!important;border-right:none;background:#0e1424;}'
        +'#cmOverlay #cmCallsFilterRow{flex-direction:row!important;justify-content:center;align-items:center;gap:10px;}'
        +'#cmOverlay #cmCallsPanel{flex:none!important;min-height:0;}'
        +'#cmOverlay #cmCallRows{max-height:none;overflow:visible!important;}'
        +'#cmOverlay #cmSidebar{order:3;flex:none!important;min-height:0;border-top:8px solid rgba(0,0,0,.35);}'
      +'}'
      +'@media (min-width:601px) and (max-height:520px){'
        +'#cmOverlay #cmLeftCol{overflow-y:auto!important;-webkit-overflow-scrolling:touch;}'
        +'#cmOverlay #cmCallsPanel{flex:none!important;min-height:0;}'
        +'#cmOverlay #cmCallRows{max-height:none;}'
        +'#cmOverlay #cmSidebar{flex:none!important;min-height:0;}'
      +'}';
    document.head.appendChild(s);
  }
  // ── Live stat widgets ──────────────────────────────────────────────────────
  function _cmBuildStats(){
    var el=document.getElementById('cmStats'); if(!el) return;
    var mem=cmMembers(), gps=0; mem.forEach(function(mm){ if(_cmLive(U(mm.unit))) gps++; });
    function stat(n,l,color){ return '<div class="cmStat"><div class="n" style="color:'+(n===0?'#64748b':(color||'#fff'))+';">'+n+'</div><div class="l">'+l+'</div></div>'; }
    if(cmIsMissing()){
      var st=_cmState&&_cmState.startedAt, pend=_cmPendingAll().length;
      el.innerHTML=stat(st?_cmMins(Date.now()-st):'—','Searching')+stat(mem.length,'Members')+stat(gps,'GPS live','#22c55e')+stat(mem.length-gps,'No signal','#f59e0b')+stat(pend,'Requests','#f59e0b');
      return;
    }
    var calls=(STATE.calls||[]).filter(function(c){ return c.status==='open'||c.status==='active'; });
    var need=calls.filter(function(c){ return !(c.responders||[]).length; }).length;
    var urgent=calls.filter(function(c){ return c.priority==='urgent'; }).length;
    var on=0, free=0; mem.forEach(function(mm){ var u=U(mm.unit); if(_cmUnitCalls(u).length) on++; else if(u!==cmLeadUnit()&&_cmLive(u)) free++; });
    el.innerHTML=stat(need,'Need units','#f59e0b')+stat(urgent,'Urgent','#f87171')+stat(on,'On a call','#22c55e')+stat(free,'Free','#22d3ee')+stat(mem.length-gps,'No signal','#9ca3af');
  }
  function _cmPendingAll(){ var out=[]; (STATE.calls||[]).forEach(function(c){ if(c.status!=='open'&&c.status!=='active') return; (c.pendingResponders||[]).forEach(function(r){ out.push({call:c,r:r}); }); }); return out; }
  // Main buttons: one row that stays at the bottom of the screen.
  function _cmBuildActions(){
    var el=document.getElementById('cmActions'); if(!el) return;
    var boss=cmAmAdmin()||myUnit()===cmLeadUnit();
    if(cmIsViewer()&&!boss){ el.innerHTML=''; return; }
    function b(fn,icon,label,bg,id){ return '<button'+(id?(' id="'+id+'"'):'')+' onclick="'+fn+'" style="background:'+bg+';"><span>'+icon+'</span>'+label+'</button>'; }
    el.innerHTML=(cmIsMissing()?(boss?b('cmEditReport()','📝','Edit report','#b91c1c'):''):b('cmNewCall()','＋','New call','#dc2626'))
      +b('cmAddMembers()','👥','Members','#1e3a5f')+b('cmBroadcast()','📣','Broadcast','#065f46')+b('cmAddNote()','💬','Chat','#1d4ed8','cmChatBtn');
  }

  // ── Active Calls panel ──────────────────────────────────────────────────────
  function _cmBuildCallsPanel(){
    var el=document.getElementById('cmCallsPanel'); if(!el) return;
    if(cmIsMissing()){
      el.innerHTML='<div id="cmCallRows" style="flex:1;overflow-y:auto;-webkit-overflow-scrolling:touch;"></div>';
      _cmRenderMissingCard();
      return;
    }
    el.innerHTML=''
      +'<div style="flex-shrink:0;padding:10px 12px 8px;border-bottom:1px solid rgba(255,255,255,.06);">'
        +'<div id="cmCallsFilterRow" style="display:flex;flex-direction:column;align-items:center;gap:8px;">'
          +'<div style="display:flex;gap:6px;overflow-x:auto;justify-content:center;">'+['all','urgent','open','active'].map(function(f){ return '<button data-f="'+f+'" data-l="'+(f==='all'?'All':f==='open'?'Need units':f==='active'?'Covered':'Urgent')+'" class="cmChipF'+(_cmCallFilter===f?' on':'')+'" onclick="cmSetCallFilter(\''+f+'\')">'+'</button>'; }).join('')+'</div>'
        +'</div>'
      +'</div>'
      +'<div id="cmCallRows" style="flex:1;overflow-y:auto;-webkit-overflow-scrolling:touch;"></div>';
    _cmRenderCallRows();
  }
  // Single subject card (the one “call” for a missing-person op), styled like an active call card.
  function _cmRenderMissingCard(){
    var el=document.getElementById('cmCallRows'); if(!el) return;
    var s=(_cmState&&_cmState.subject)||{};
    var linked=(STATE.calls||[]).find(function(c){ return c.id===((_cmState&&_cmState.linkedCallId)); });
    var callNo=linked&&linked.callNum?('#'+linked.callNum):'';
    var started=(_cmState&&_cmState.startedAt)?new Date(_cmState.startedAt):null;
    var elapsed=started?Math.round((Date.now()-started.getTime())/60000):0;
    var elapsedStr=elapsed>=60?(Math.floor(elapsed/60)+'h '+(elapsed%60)+'m'):(elapsed+' min');
    function row(icon,label,val,color){ return val?('<div style="display:flex;gap:8px;font-size:13px;line-height:1.4;margin-top:6px;"><span style="flex-shrink:0;">'+icon+'</span><span style="color:'+(color||'#e5e7eb')+';"><b style="color:#94a3b8;font-weight:700;">'+label+'</b> '+escapeHTML(val)+'</span></div>'):''; }
    el.innerHTML='<div style="margin:8px;border-radius:14px;overflow:hidden;background:linear-gradient(160deg,#7f1d1d,#b91c1c);border:1px solid rgba(248,113,113,.5);box-shadow:0 2px 12px rgba(0,0,0,.35);">'
      +'<div style="background:var(--red,#dc2626);color:#fff;font-size:11px;font-weight:800;padding:5px 13px;letter-spacing:.5px;display:flex;justify-content:space-between;"><span>🔍 MISSING PERSON</span><span>'+(callNo||'')+'</span></div>'
      +'<div style="padding:13px;">'
        +'<div style="display:flex;gap:12px;align-items:flex-start;">'
          +(s.photo?'<img src="'+s.photo+'" onclick="event.stopPropagation();cmPhotoView(this.src,true)" alt="Photo, tap to enlarge" style="cursor:zoom-in;width:70px;height:70px;border-radius:11px;object-fit:cover;flex-shrink:0;border:2px solid rgba(255,255,255,.5);"/>':'<div style="width:70px;height:70px;border-radius:11px;background:rgba(0,0,0,.25);display:flex;align-items:center;justify-content:center;font-size:30px;flex-shrink:0;">👤</div>')
          +'<div style="min-width:0;flex:1;"><div style="font-size:19px;font-weight:800;color:#fff;line-height:1.1;">'+escapeHTML(s.name||'Unknown')+(s.age?(' <span style=\'font-size:14px;opacity:.85;\'>· '+escapeHTML(s.age)+'</span>'):'')+'</div>'
            +'<div style="font-size:12px;color:#fecaca;margin-top:3px;">Searching '+elapsedStr+'</div></div>'
        +'</div>'
        +_cmPicRow()
        +row('📍','Last seen',(s.lastSeenAddr||'')+(s.lastSeenTime?(' · '+s.lastSeenTime):''),'#fff')
        +row('👤','Description',s.desc,'#fff')
        +row('👕','Clothing',s.clothing,'#fde68a')
        +row('⚕️','Medical',s.medical,'#fca5a5')
        +(linked&&linked.phone?'<a href="tel:'+linked.phone+'" style="display:inline-block;margin-top:10px;background:rgba(34,197,94,.25);border:1px solid rgba(34,197,94,.55);color:#fff;text-decoration:none;border-radius:9px;padding:7px 13px;font-size:13px;font-weight:800;">📞 Caller</a>':'')
      +'</div></div>';
  }
  // Edit the missing-person report: subject fields → config.subject, re-geocode
  // last-seen if it changed, and keep the linked dispatch call in sync.
  function cmEditReport(){
    if(!(cmAmAdmin()||myUnit()===cmLeadUnit())){ showToast('Only the lead or an admin can edit'); return; }
    var s=(_cmState&&_cmState.subject)||{};
    _cmPicked=_cmPics(); _cmPicGone=[]; _cmPicBusy=0;
    function fld(id,label,val,ph){ return '<label style="font-size:11px;font-weight:800;color:#64748b;text-transform:uppercase;letter-spacing:.04em;display:block;margin-top:10px;">'+label+'</label><input id="'+id+'" value="'+escapeHTML(val||'')+'" placeholder="'+(ph||'')+'" style="width:100%;padding:10px;border:1.5px solid #ddd;border-radius:9px;font-size:14px;margin-top:4px;box-sizing:border-box;"/>'; }
    var body=''
      +'<div style="display:flex;gap:10px;align-items:center;">'
        +_cmPhotoBoxHTML()
        +'<div style="flex:1;">'+fld('mpeName','Name',s.name,'Full name')+'</div>'
      +'</div>'
      +_cmPickedRow
      +'<div style="display:flex;gap:10px;"><div style="flex:1;">'+fld('mpeAge','Age',s.age,'e.g. 74')+'</div></div>'
      +'<label style="font-size:11px;font-weight:800;color:#64748b;text-transform:uppercase;letter-spacing:.04em;display:block;margin-top:10px;">Last seen — address</label><div style="position:relative;margin-top:4px;"><input id="mpeAddr" value="'+escapeHTML(s.lastSeenAddr||'')+'" placeholder="Street, town" autocomplete="off" oninput="addrAutoLookup(this,\'\',\'\')" onblur="setTimeout(()=>{var b=document.getElementById(\'mpeAddrSuggest\');if(b)b.style.display=\'none\';},200)" style="width:100%;padding:10px;border:1.5px solid #ddd;border-radius:9px;font-size:14px;box-sizing:border-box;"/><div id="mpeAddrSuggest" class="addr-suggest" style="display:none;"></div></div>'
      +fld('mpeTime','Last seen — time',s.lastSeenTime,'e.g. 3:15 PM')
      +fld('mpeDesc','Description',s.desc,'Height, build, hair…')
      +fld('mpeClothing','Clothing',s.clothing,'What they were wearing')
      +fld('mpeMedical','Medical / notes',s.medical,'Conditions, meds, risk')
      +'<button onclick="cmSaveReport()" style="width:100%;margin-top:16px;background:#16a34a;color:#fff;border:none;border-radius:12px;padding:14px;font-weight:800;font-size:15px;cursor:pointer;">Save report</button>';
    _cmSheet('✎ Edit Missing Person Report', body); _cmDrawPicked();
  }
  function cmSaveReport(){
    var g=function(id){ var e=document.getElementById(id); return e?e.value.trim():''; };
    var s=Object.assign({}, (_cmState&&_cmState.subject)||{});
    var oldAddr=s.lastSeenAddr||'';
    s.name=g('mpeName')||'Unknown'; s.age=g('mpeAge'); s.lastSeenAddr=g('mpeAddr'); s.lastSeenTime=g('mpeTime');
    s.desc=g('mpeDesc'); s.clothing=g('mpeClothing'); s.medical=g('mpeMedical');
    if(_cmPicBusy>0){ showToast('Photos are still loading. Try again in a second'); return; }
    var first=_cmPicked[0]; s.photo=first?first.src:''; if(first&&first.id) _cmPicGone.push(first.id);   // an extra moved up to main
    _cmSaveExtraPics(_cmPicked); _cmPicGone.forEach(function(id){ db().collection('commandLog').doc(id).delete().catch(function(){}); }); _cmPicGone=[];
    db().collection('config').doc('commandMode').update({ subject:s }).catch(function(){});
    // Keep the linked dispatch call in sync (caller name, address, notes)
    try{
      var linked=(STATE.calls||[]).find(function(c){ return c.id===((_cmState&&_cmState.linkedCallId)); });
      if(linked){ linked.caller=s.name; linked.address=s.lastSeenAddr||linked.address; linked.notes='Last seen: '+(s.lastSeenTime||'')+(s.medical?(' · '+s.medical):''); _cmSyncCall(linked); }
    }catch(e){}
    if(s.lastSeenAddr && s.lastSeenAddr!==oldAddr){ _cmGeocodeLastSeen(s.lastSeenAddr); }
    _cmAddLog('✎ Report updated by BC-'+myUnit(),'note');
    var sh=document.getElementById('cmSheet'); if(sh) sh.remove(); showToast('✅ Report saved'); _cmRenderMissingCard();
  }
  function cmSetCallFilter(f){ _cmCallFilter=f; var p=document.getElementById('cmCallsPanel'); if(p) p.querySelectorAll('.cmChipF').forEach(function(b){ b.classList.toggle('on', b.getAttribute('data-f')===f); }); _cmRenderCallRows(); }
  function cmCallSearchInput(v){ _cmCallSearch=v; _cmRenderCallRows(); }
  function _cmActiveCalls(){
    var arr=(STATE.calls||[]).filter(function(c){ return c.status==='open'||c.status==='active'; });
    if(_cmCallFilter==='urgent') arr=arr.filter(function(c){ return c.priority==='urgent'; });
    else if(_cmCallFilter==='open') arr=arr.filter(function(c){ return !(c.responders||[]).length; });
    else if(_cmCallFilter==='active') arr=arr.filter(function(c){ return !!(c.responders||[]).length; });
    var q=(_cmCallSearch||'').toLowerCase().trim();
    if(q) arr=arr.filter(function(c){ var tl=cleanLabel?cleanLabel(CALL_TYPE_LABELS[c.type]||c.type||''):(c.type||''); return (('#'+(c.callNum||''))+' '+tl+' '+(c.town||'')+' '+(c.address||'')+' bc-'+U(c.createdBy||'')).toLowerCase().indexOf(q)>=0; });
    arr.sort(function(a,b){ var au=a.priority==='urgent'?0:1, bu=b.priority==='urgent'?0:1, an=(a.responders||[]).length?1:0, bn=(b.responders||[]).length?1:0; return au-bu||an-bn||(a.createdAt||0)-(b.createdAt||0); });   // urgent, then uncovered, then longest waiting
    return arr;
  }
  function _cmRenderCallRows(){
    var el=document.getElementById('cmCallRows'); if(!el) return;
    var TC=(typeof TOWN_COLORS!=='undefined'&&TOWN_COLORS)?TOWN_COLORS:{};
    var _all=(STATE.calls||[]).filter(function(c){ return c.status==='open'||c.status==='active'; }), _cnt={ all:_all.length, urgent:_all.filter(function(c){ return c.priority==='urgent'; }).length, open:_all.filter(function(c){ return !(c.responders||[]).length; }).length }; _cnt.active=_cnt.all-_cnt.open;
    document.querySelectorAll('#cmCallsFilterRow .cmChipF').forEach(function(b){ b.textContent=b.getAttribute('data-l')+' '+_cnt[b.getAttribute('data-f')]; });
    el.innerHTML=_cmActiveCalls().map(function(c){
      var urgent=c.priority==='urgent'&&c.status!=='done';
      var cls=urgent?'urgent':(c.status||'open');
      var typeRaw=c.type||'other';
      var tl=cleanLabel?cleanLabel(typeRaw.indexOf('other:')===0?typeRaw.replace('other:',''):(CALL_TYPE_LABELS[typeRaw]||typeRaw)):typeRaw;
      var town=cardTown?cardTown(c):(c.town||'');
      var tcol=(TC[town]||TC.Other||'#f59e0b');
      var ts=c.createdAt?new Date(c.createdAt):null;
      var timeStr=ts?_cmMins(Date.now()-ts.getTime()):'';
      var addr=(typeof fmtLocCardHTML==='function')?fmtLocCardHTML(c):escapeHTML(String(c.address||'').replace(/\s*—?\s*📍.*$/,''));
      var badges=(typeof _respNumBadges==='function')?(_respNumBadges(c)||''):'';
      var pending=(c.pendingResponders||[]).length;
      var sc=c.status==='active'?'#16a34a':'#d97706';
      var townChip=town?'<span style="display:inline-flex;align-items:center;background:color-mix(in srgb,'+tcol+' 24%,transparent);border:1px solid color-mix(in srgb,'+tcol+' 55%,transparent);color:#fff;padding:2px 10px;border-radius:7px;font-size:13px;font-weight:700;white-space:nowrap;text-shadow:0 1px 2px rgba(0,0,0,.45);">'+escapeHTML(town)+'</span>':'<span></span>';
      var cardBg=urgent?'linear-gradient(160deg,#7f1d1d,#b91c1c)':(c.status==='active'?'linear-gradient(160deg,#14532d,#16a34a)':'linear-gradient(160deg,#1e293b,#334155)');
      return '<div class="call-card '+cls+(_cmSelCall===c.id?' sel':'')+'" onclick="_cmCallPopup(\''+c.id+'\')" style="cursor:pointer;background:'+cardBg+';border-radius:12px;border-left:4px solid '+(urgent?'#ef4444':c.status==='active'?'#22c55e':'#64748b')+';">'
        +(urgent?'<div style="background:var(--red);color:#fff;font-size:11px;font-weight:800;padding:4px 13px;letter-spacing:.5px;">URGENT</div>':'')
        +'<div class="call-card-header">'
          +'<div style="flex:1;min-width:0;">'
            +'<div class="call-card-type" style="color:#fff;">'+escapeHTML(tl)+'</div>'
            +'<div class="call-card-addr">'+addr+'</div>'
            +(c.notes?'<div style="font-size:13px;font-weight:600;color:#fff;margin-top:6px;padding:7px 10px;background:rgba(255,255,255,.13);border:1px solid rgba(255,255,255,.16);border-radius:9px;line-height:1.4;text-shadow:0 1px 2px rgba(0,0,0,.35);">'+escapeHTML(c.notes)+'</div>':'')
          +'</div>'
          +'<div style="display:flex;flex-direction:column;align-items:flex-end;gap:5px;flex-shrink:0;">'
            +'<div style="background:'+sc+';color:#fff;padding:4px 11px;border-radius:8px;font-size:12px;font-weight:800;letter-spacing:.4px;text-shadow:0 1px 1px rgba(0,0,0,.3);">'+((c.responders||[]).length?'ACTIVE':'OPEN')+'</div>'
            +(pending?'<div style="background:var(--amber);color:#fff;padding:3px 9px;border-radius:7px;font-size:11px;font-weight:800;white-space:nowrap;">✋ '+pending+'</div>':'')
          +'</div>'
        +'</div>'
        +(badges?'<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:0 13px;margin:2px 0 4px;">'+badges+'</div>':'')
        +'<div class="call-card-corner">'+townChip+'<span style="display:inline-flex;align-items:center;gap:6px;white-space:nowrap;">'+(c.phone?'<a href="tel:'+c.phone+'" onclick="event.stopPropagation()" title="Call caller" style="text-decoration:none;font-size:15px;background:rgba(34,197,94,.22);border:1px solid rgba(34,197,94,.5);border-radius:7px;padding:1px 7px;">📞</a>':'')+'<span style="font-family:\'DM Mono\',monospace;font-weight:700;">#'+(c.callNum||'—')+'</span><span style="opacity:.55;">·</span><span>'+timeStr+'</span></span></div>'
      +'</div>';
    }).join('')||'<div style="padding:16px 12px;color:#94a3b8;font-size:13px;text-align:center;">No calls here right now.</div>';
  }
  function _cmLogLabel(e){
    var who=e.responder?(' · BC-'+U(e.responder)):(e.dispatcher?(' · BC-'+U(e.dispatcher)):(e.by?(' · BC-'+U(e.by)):''));
    var m={ responder_pending:'Requested to respond', responder_approved:'Responder approved', auto_approved:'Auto-approved (urgent)', completed:'Call completed', cancelled:'Call cancelled', created:'Call created', escalated:'Escalated to urgent', deescalated:'De-escalated' };
    return (m[e.action]||String(e.action||'update').replace(/_/g,' '))+who;
  }
  // Alert wording helpers live in index.html; these fall back safely if a phone still has the older page cached.
  function _nType(c){ try{ if(typeof window._nType==='function') return window._nType(c); }catch(e){} return String((c&&c.type)||'').replace('other:','').replace(/_/g,' '); }
  function _nWhat(c){ try{ if(typeof window._nWhat==='function') return window._nWhat(c); }catch(e){} return [_nType(c), (c&&c.address)||'', (c&&c.town)||''].filter(Boolean).join(' · '); }
  function _cmSyncCall(c){ try{ if(typeof firestoreUpsertCall==='function') firestoreUpsertCall(c); else db().collection('calls').doc(String(c.id)).set(c,{merge:true}); }catch(e){} try{ if(typeof save==='function') save(); if(typeof renderCalls==='function') renderCalls(); }catch(e){} }
  function cmEscalate(id){
    var c=(STATE.calls||[]).find(function(x){ return x.id===id; }); if(!c) return;
    var to=c.priority==='urgent'?'normal':'urgent'; c.priority=to;
    try{ if(typeof logCallEvent==='function') logCallEvent(c, to==='urgent'?'escalated':'deescalated', {by:myUnit()}); }catch(e){}
    _cmSyncCall(c); _cmAddLog((to==='urgent'?'▲ Escalated':'▽ De-escalated')+' call #'+(c.callNum||'')+' by BC-'+myUnit(),'status');
    if(to==='urgent'){ cmMembers().forEach(function(mm){ try{ sendPush({ target:'unit', unit:U(mm.unit), title:'🚨 Call #'+(c.callNum||'')+' is now URGENT', body:_nWhat(c), url:'/cobc-dispatch/?page=dispatch', urgent:'true' }); }catch(e){} }); }
    showToast(to==='urgent'?'🚨 Escalated':'De-escalated'); _cmCallPopup(id);
  }
  function _cmCallTypeLabel(c){ var r=(c&&c.type)||''; return cleanLabel?cleanLabel(r.indexOf('other:')===0?r.replace('other:',''):(CALL_TYPE_LABELS[r]||r)):r; }
  // Complete = the same steps as Dispatch (who responded, CC / CNC, alert to everyone, WhatsApp).
  function cmClearCall(id){
    var c=(STATE.calls||[]).find(function(x){ return x.id===id; }); if(!c) return;
    if(cmIsLinkedMissingCall(id)){ showToast('This is the search itself. Use End to close it'); return; }
    var s=document.getElementById('cmSheet'); if(s) s.remove(); _cmSelCall=null;
    _cmRaise('callCompleteModal'); _cmRaise('whoRespondedModal');
    try{ openCompleteModal(id); _cmRaise('callCompleteModal'); _cmRaise('whoRespondedModal'); }catch(e){ showToast('Could not open. Complete it from Dispatch'); }
  }
  function _cmCloseNotePrompt(id){
    var c=(STATE.calls||[]).find(function(x){ return x.id===id; }); if(!c) return;
    var tl=_cmCallTypeLabel(c), phone=c.phone||c.callerPhone||'';
    var body=''
      +'<div style="font-size:13px;color:#111827;font-weight:800;margin-bottom:3px;">Call #'+(c.callNum||'')+' · '+escapeHTML(tl)+'</div>'
      +'<div style="font-size:12px;color:#6b7280;margin-bottom:12px;">'+(phone?('☎ '+escapeHTML(phone)):'no phone on file')+'</div>'
      +'<label style="font-size:11px;font-weight:800;color:#64748b;text-transform:uppercase;letter-spacing:.04em;">Closing notes</label>'
      +'<textarea id="cmCloseNote" rows="3" placeholder="Outcome / disposition / what happened…" style="width:100%;padding:11px;border:1.5px solid #ddd;border-radius:9px;font-size:14px;margin:6px 0 12px;box-sizing:border-box;resize:vertical;"></textarea>'
      +'<div style="display:flex;gap:8px;"><button onclick="cmSkipCloseNote(\''+id+'\')" style="flex:1;background:#f1f5f9;color:#475569;border:none;border-radius:10px;padding:13px;font-weight:800;font-size:14px;cursor:pointer;">Skip</button><button onclick="cmSaveCloseNote(\''+id+'\')" style="flex:1.5;background:#16a34a;color:#fff;border:none;border-radius:10px;padding:13px;font-weight:800;font-size:14px;cursor:pointer;">Save note</button></div>';
    _cmSheet('📝 Closing note — Call #'+(c.callNum||''), body);
  }
  function _cmClosingLog(c,note){
    var tl=_cmCallTypeLabel(c), phone=c.phone||c.callerPhone||'';
    _cmAddLog('✅ Call #'+(c.callNum||'')+' completed · '+tl+(phone?(' · ☎ '+phone):'')+(note?(' · “'+note+'”'):'')+' — by BC-'+myUnit(),'status');
    if(note){ try{ if(typeof logCallEvent==='function') logCallEvent(c,'note',{note:'Closing note: '+note, by:myUnit(), viaCommand:true}); }catch(e){} }
    try{ c.cmClosed=true; _cmSyncCall(c); }catch(e){}
  }
  // Fire the closing-note prompt whenever a call flips to done while an op is open —
  // whether command cleared it, a dispatcher completed it, or a member's close
  // request (CC/CNC) was approved. c.cmClosed (synced) dedupes across devices.
  function _cmDetectCompletions(){
    if(!cmIsActive()||!document.getElementById('cmOverlay')) return;
    (STATE.calls||[]).forEach(function(c){
      var prev=_cmSeenStatus[c.id]; _cmSeenStatus[c.id]=c.status;
      if(prev===undefined||c.status!=='done'||prev==='done') return;
      if(_cmClosedHandled[c.id]){ return; }
      if(c.cmClosed){ _cmClosedHandled[c.id]=1; return; }
      _cmClosedHandled[c.id]=1;
      _cmCloseNotePrompt(c.id);
    });
  }
  function cmSaveCloseNote(id){
    var c=(STATE.calls||[]).find(function(x){ return x.id===id; }); if(!c){ var s0=document.getElementById('cmSheet'); if(s0) s0.remove(); return; }
    var el=document.getElementById('cmCloseNote'); var note=el?(el.value||'').trim():'';
    if(note){ c.notes=(c.notes?(c.notes+' | '):'')+'Closing note (BC-'+myUnit()+'): '+note; try{ _cmSyncCall(c); }catch(e){} }
    _cmClosingLog(c,note); var s=document.getElementById('cmSheet'); if(s) s.remove(); showToast(note?'Note saved to log':'Call completed');
  }
  function cmSkipCloseNote(id){ var c=(STATE.calls||[]).find(function(x){ return x.id===id; }); if(c) _cmClosingLog(c,''); var s=document.getElementById('cmSheet'); if(s) s.remove(); }
  function cmCancelCallCmd(id){
    var c=(STATE.calls||[]).find(function(x){ return x.id===id; }); if(!c) return;
    if(typeof window.cancelCall==='function'){ var s=document.getElementById('cmSheet'); if(s) s.remove(); try{ window.cancelCall(id); }catch(e){} _cmAddLog('✕ Call #'+(c.callNum||'')+' cancel requested by BC-'+myUnit(),'status'); setTimeout(_cmRefreshView,400); return; }
    if(!confirm('Cancel call #'+(c.callNum||'')+'?')) return;
    c.status='cancelled'; c.cancelledAt=Date.now();
    try{ if(typeof logCallEvent==='function') logCallEvent(c,'cancelled',{by:myUnit(),viaCommand:true}); }catch(e){}
    _cmSyncCall(c); _cmAddLog('✕ Call #'+(c.callNum||'')+' cancelled by BC-'+myUnit(),'status');
    showToast('Call cancelled'); var s2=document.getElementById('cmSheet'); if(s2) s2.remove(); _cmSelCall=null; _cmRefreshView();
  }

  function _cmRenderSubjectBar(){
    if(!cmIsMissing()) return; var el=document.getElementById('cmSubjectBar'); if(!el) return;
    var s=(_cmState&&_cmState.subject)||{};
    el.innerHTML='<div style="display:flex;gap:12px;padding:10px 14px;color:#fde68a;align-items:center;">'
      +(s.photo?'<img src="'+s.photo+'" onclick="event.stopPropagation();cmPhotoView(this.src,true)" alt="Photo, tap to enlarge" style="cursor:zoom-in;width:56px;height:56px;border-radius:10px;object-fit:cover;flex-shrink:0;border:2px solid #b45309;"/>':'<div style="width:56px;height:56px;border-radius:10px;background:#3f2d0a;display:flex;align-items:center;justify-content:center;font-size:22px;flex-shrink:0;">👤</div>')
      +'<div style="min-width:0;font-size:12px;line-height:1.5;">'
        +'<div style="font-size:15px;font-weight:800;color:#fff;">'+escapeHTML(s.name||'Unknown')+(s.age?(' · '+escapeHTML(s.age)):'')+'</div>'
        +(s.desc?'<div>'+escapeHTML(s.desc)+'</div>':'')
        +(s.clothing?'<div style="color:#fcd34d;">👕 '+escapeHTML(s.clothing)+'</div>':'')
        +(s.lastSeenAddr?'<div style="color:#fca5a5;">📍 Last seen '+escapeHTML(s.lastSeenAddr)+(s.lastSeenTime?(' · '+escapeHTML(s.lastSeenTime)):'')+'</div>':'')
        +(s.medical?'<div style="color:#f87171;font-weight:700;">⚕️ '+escapeHTML(s.medical)+'</div>':'')
      +'</div></div>';
  }

  function _cmInitMap(){
    var el=document.getElementById('cmMap'); if(!el) return;
    if(_cmMapKeep && _cmMapKeepDiv){
      // Reopen: put the same map back (no new map load), then redraw pins/lines on it.
      if(el!==_cmMapKeepDiv && el.parentNode) el.parentNode.replaceChild(_cmMapKeepDiv, el);
      _cmMap=_cmMapKeep;
      try{ google.maps.event.trigger(_cmMap,'resize'); }catch(e){}
      _cmRefreshView();
      return;
    }
    _cmMap=new google.maps.Map(el,{ center:{lat:40.8976,lng:-74.0160}, zoom:13, mapTypeControl:false, streetViewControl:false, fullscreenControl:false, styles:[{elementType:'geometry',stylers:[{color:'#1d2c4d'}]},{elementType:'labels.text.fill',stylers:[{color:'#8ec3b9'}]},{elementType:'labels.text.stroke',stylers:[{color:'#1a3646'}]},{featureType:'road',elementType:'geometry',stylers:[{color:'#304a7d'}]},{featureType:'water',elementType:'geometry',stylers:[{color:'#0e1626'}]},{featureType:'poi',stylers:[{visibility:'off'}]}] });
    _cmMap._isGoogle=true;
    // Freehand drawing (missing mode): mousedown starts a line, drag extends it.
    _cmMap.addListener('mousedown', function(e){ if(_cmDrawMode==='draw'){ _cmDrawStart(e.latLng); } });
    _cmMap.addListener('mousemove', function(e){ if(_cmDrawMode==='draw'&&_cmCurDraw){ _cmDrawExtend(e.latLng); } });
    _cmMap.addListener('mouseup', function(){ if(_cmDrawMode==='draw'&&_cmCurDraw){ _cmDrawEnd(); } });
    _cmRefreshView();
  }
  function _cmDrawStart(ll){ var id='d'+Date.now(); _cmCurDraw={ id:id, points:[{lat:ll.lat(),lng:ll.lng()}], poly:new google.maps.Polyline({ map:_cmMap, path:[{lat:ll.lat(),lng:ll.lng()}], strokeColor:'#f472b6', strokeWeight:4, strokeOpacity:0.95 }) }; }
  function _cmDrawExtend(ll){ _cmCurDraw.points.push({lat:ll.lat(),lng:ll.lng()}); _cmCurDraw.poly.setPath(_cmCurDraw.points); }
  function _cmDrawEnd(){
    if(!_cmCurDraw||_cmCurDraw.points.length<2){ if(_cmCurDraw&&_cmCurDraw.poly) _cmCurDraw.poly.setMap(null); _cmCurDraw=null; return; }
    var drawings=((_cmState&&_cmState.drawings)||[]).concat([{ id:_cmCurDraw.id, points:_cmCurDraw.points }]);
    _cmCurDraw.poly.setMap(null); _cmCurDraw=null;
    db().collection('config').doc('commandMode').update({ drawings:drawings }).catch(function(){});
  }
  function cmToggleDraw(){ _cmDrawMode=_cmDrawMode==='draw'?'off':'draw'; _cmDrawSync(); }
  function cmToggleErase(){ _cmDrawMode=_cmDrawMode==='erase'?'off':'erase'; _cmDrawSync(); }
  function _cmDrawSync(){
    if(_cmMap&&_cmMap._isGoogle) _cmMap.setOptions({ draggable:_cmDrawMode==='off', gestureHandling:_cmDrawMode==='off'?'auto':'none' });
    var d=document.getElementById('cmDrawBtn'), e=document.getElementById('cmEraseBtn');
    if(d){ d.style.background=_cmDrawMode==='draw'?'#db2777':'rgba(11,18,32,.9)'; d.textContent=_cmDrawMode==='draw'?'✏️ Done':'✏️ Draw'; }
    if(e){ e.style.background=_cmDrawMode==='erase'?'#dc2626':'rgba(11,18,32,.9)'; e.textContent=_cmDrawMode==='erase'?'🧹 Done':'🧹 Erase'; }
    showToast(_cmDrawMode==='draw'?'Drag on the map to draw':_cmDrawMode==='erase'?'Tap a drawn line to erase it':'Drawing off');
  }
  function _cmEraseDrawing(id){
    var drawings=((_cmState&&_cmState.drawings)||[]).filter(function(x){ return x.id!==id; });
    db().collection('config').doc('commandMode').update({ drawings:drawings }).catch(function(){});
  }
  function _cmMapFallback(){ var el=document.getElementById('cmMap'); if(el) el.innerHTML='<div style="color:#94a3b8;padding:20px;font-size:13px;">Map unavailable — check connection.</div>'; }
  function _transIcon(){ return { url:'data:image/svg+xml;base64,'+btoa('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"></svg>'), size:new google.maps.Size(1,1), anchor:new google.maps.Point(0,0) }; }
  function _cmDotIcon(color,big){ var r=big?7:6, s=big?20:18, c=s/2; var svg='<svg xmlns="http://www.w3.org/2000/svg" width="'+s+'" height="'+s+'"><circle cx="'+c+'" cy="'+c+'" r="'+r+'" fill="'+color+'" stroke="#fff" stroke-width="2.5"/></svg>'; return { url:'data:image/svg+xml;base64,'+btoa(svg), size:new google.maps.Size(s,s), anchor:new google.maps.Point(c,c), labelOrigin:new google.maps.Point(c,s+8) }; }
  function _cmUnitOnCall(u){ try{ return (STATE.calls||[]).some(function(c){ if(c.status!=='open'&&c.status!=='active') return false; return (c.responders||[]).some(function(r){ return U(r.unit)===u; }); }); }catch(e){ return false; } }
  function _cmMemberColor(u,loc){ if(u===cmLeadUnit()) return '#3b82f6'; if(!loc||(Date.now()-(loc.at||0))>CM_STALE_MS) return '#9ca3af'; return (cmIsMissing()||_cmUnitOnCall(u))?'#22c55e':'#22d3ee'; }
  function _cmUnitCalls(u){ return (STATE.calls||[]).filter(function(c){ return (c.status==='open'||c.status==='active')&&(c.responders||[]).some(function(r){ return U(r.unit)===u; }); }); }
  function _cmMins(ms){ var m=Math.max(0,Math.round(ms/60000)); return m<60?(m+' min'):(Math.floor(m/60)+'h '+(m%60)+'m'); }
  function _cmLive(u){ var l=_cmLocs[u]; return !!(l&&(Date.now()-(l.at||0))<=CM_STALE_MS); }
  // What this member is doing right now, in words.
  function _cmUnitStatus(u){
    var lead=u===cmLeadUnit(), l=_cmLocs[u], bits=[];
    if(lead) bits.push('Lead');
    if(!cmIsMissing()){ var on=_cmUnitCalls(u); if(on.length) bits.push('On '+on.map(function(c){ return '#'+(c.callNum||'—'); }).join(', ')); else if(!lead&&_cmLive(u)) bits.push('Free'); }
    else if(!lead&&_cmLive(u)) bits.push('Searching');
    if(!_cmLive(u)) bits.push(l&&l.at?('no signal '+_cmMins(Date.now()-l.at)):'no signal');
    return bits.join(' · ');
  }
  function _cmCallLatLng(call){
    if(_cmCallCoords[call.id]) return _cmCallCoords[call.id];
    var m=String(call.address||'').match(/(-?\d{1,3}\.\d{3,})\s*,\s*(-?\d{1,3}\.\d{3,})/);
    if(m){ var v={lat:parseFloat(m[1]),lng:parseFloat(m[2])}; _cmCallCoords[call.id]=v; return v; }
    try{ geocodeCallAddress(call).then(function(g){ if(g){ _cmCallCoords[call.id]=g; if(document.getElementById('cmOverlay')) _cmRefreshView(); } }); }catch(e){}
    return null;
  }

  function _cmRefreshView(){
    _cmDetectCompletions();
    _cmBuildStats(); if(!cmIsMissing()) _cmRenderCallRows(); else _cmRenderMissingCard();
    if(!_cmMap||!_cmMap._isGoogle){ _cmBuildSidebar(); return; }
    var G=google.maps, seen={};
    // Members + breadcrumb trails
    cmMembers().forEach(function(mm){
      var u=U(mm.unit); var loc=_cmLocs[u]; if(!loc) return; seen[u]=1;
      var color=_cmMemberColor(u,loc);
      var mk=_cmMarkers[u];
      if(!mk){ mk=new G.Marker({ map:_cmMap }); mk.addListener('click', function(){ _cmMemberPopup(u); }); _cmMarkers[u]=mk; }
      mk.setPosition({lat:loc.lat,lng:loc.lng});
      mk.setIcon(_cmDotIcon(color));
      mk.setLabel({ text:'BC-'+u, color:color, fontWeight:'800', fontSize:'13px' });
      if(cmIsMissing() && _cmBreadcrumbSel[u] && Array.isArray(loc.trail) && loc.trail.length>1){
        var path=loc.trail.map(function(p){ return {lat:p.lat,lng:p.lng}; });
        if(_cmTrails[u]) _cmTrails[u].setPath(path);
        else _cmTrails[u]=new G.Polyline({ map:_cmMap, path:path, strokeColor:color, strokeOpacity:0.6, strokeWeight:3 });
        _cmTrails[u].setOptions({strokeColor:color});
      } else if(_cmTrails[u]){ _cmTrails[u].setMap(null); delete _cmTrails[u]; }
    });
    Object.keys(_cmMarkers).forEach(function(u){ if(!seen[u]){ _cmMarkers[u].setMap(null); delete _cmMarkers[u]; if(_cmTrails[u]){ _cmTrails[u].setMap(null); delete _cmTrails[u]; } } });
    // Calls
    var cseen={};
    (STATE.calls||[]).forEach(function(c){
      if(c.status!=='open'&&c.status!=='active') return;
      var ll=_cmCallLatLng(c); if(!ll) return; cseen[c.id]=1;
      var _street=String(c.address||'').replace(/\s*—?\s*📍.*$/,'').split(',')[0].trim();
      var lbl='#'+(c.callNum||'')+(_street?(' · '+_street):'');
      var mk=_cmCallMarkers[c.id];
      if(!mk){ mk=new G.Marker({ map:_cmMap, zIndex:999 }); mk.addListener('click', function(){ if(typeof openCallDetail==='function'){ openCallDetail(c.id); _cmRaise('callDetailModal'); } else _cmCallPopup(c.id); }); _cmCallMarkers[c.id]=mk; }
      mk.setPosition(ll); mk.setIcon(_cmDotIcon(c.priority==='urgent'?'#dc2626':'#ef4444',true)); mk.setLabel({ text:lbl, color:'#fff', fontWeight:'800', fontSize:'13px' });
    });
    Object.keys(_cmCallMarkers).forEach(function(id){ if(!cseen[id]){ _cmCallMarkers[id].setMap(null); delete _cmCallMarkers[id]; } });
    // Missing: last-seen pin + auto grid
    if(cmIsMissing()){
      var sub=(_cmState&&_cmState.subject)||{};
      if(sub.lastSeenLat!=null){
        var _canDragPin=(cmAmAdmin()||myUnit()===cmLeadUnit());
        if(!_cmLastSeenMk){ _cmLastSeenMk=new G.Marker({ map:_cmMap, icon:_transIcon(), zIndex:1200, draggable:_canDragPin, cursor:_canDragPin?'move':'default' }); _cmMap.setCenter({lat:sub.lastSeenLat,lng:sub.lastSeenLng}); _cmMap.setZoom(15);
          if(_canDragPin){ _cmLastSeenMk.addListener('dragend', function(e){ _cmMoveLastSeen(e.latLng.lat(), e.latLng.lng()); }); }
        }
        _cmLastSeenMk.setDraggable(_canDragPin);
        _cmLastSeenMk.setPosition({lat:sub.lastSeenLat,lng:sub.lastSeenLng});
        _cmLastSeenMk.setLabel({ text:(_canDragPin?'★ Last seen (drag)':'★ Last seen'), color:'#f59e0b', fontWeight:'800', fontSize:'14px' });
      }
      var gseen={};
      ((_cmState&&_cmState.grid)||[]).forEach(function(g){
        gseen[g.id]=1;
        if(!_cmGridShapes[g.id]){
          _cmGridShapes[g.id]={
            rect:new G.Rectangle({ map:_cmMap, bounds:{north:g.n,south:g.s,east:g.e,west:g.w}, strokeColor:'#a78bfa', strokeOpacity:0.7, strokeWeight:1, fillColor:'#a78bfa', fillOpacity:0.06 }),
            lbl:new G.Marker({ map:_cmMap, position:{lat:g.lat,lng:g.lng}, icon:_transIcon(), label:{ text:g.label, color:'#c4b5fd', fontWeight:'800', fontSize:'16px' } })
          };
        }
      });
      Object.keys(_cmGridShapes).forEach(function(id){ if(!gseen[id]){ _cmGridShapes[id].rect.setMap(null); _cmGridShapes[id].lbl.setMap(null); delete _cmGridShapes[id]; } });
      // Freehand drawings
      var dseen={};
      ((_cmState&&_cmState.drawings)||[]).forEach(function(d){
        dseen[d.id]=1;
        if(!_cmDrawObjs[d.id]){
          var pl=new G.Polyline({ map:_cmMap, path:d.points, strokeColor:'#f472b6', strokeWeight:4, strokeOpacity:0.95 });
          pl.addListener('click', function(){ if(_cmDrawMode==='erase') _cmEraseDrawing(d.id); });
          _cmDrawObjs[d.id]=pl;
        }
      });
      Object.keys(_cmDrawObjs).forEach(function(id){ if(!dseen[id]){ _cmDrawObjs[id].setMap(null); delete _cmDrawObjs[id]; } });
    }
    // Manual sectors (command)
    var sseen={};
    ((_cmState&&_cmState.sectors)||[]).forEach(function(s){ sseen[s.id]=1; var mk=_cmSectorMarkers[s.id]; if(!mk){ mk=new G.Marker({ map:_cmMap, icon:_transIcon() }); _cmSectorMarkers[s.id]=mk; } mk.setPosition({lat:s.lat,lng:s.lng}); mk.setLabel({ text:'⬡ '+s.label, color:'#a78bfa', fontWeight:'800', fontSize:'13px' }); });
    Object.keys(_cmSectorMarkers).forEach(function(id){ if(!sseen[id]){ _cmSectorMarkers[id].setMap(null); delete _cmSectorMarkers[id]; } });
    // Lead auto-logs new calls + keeps every roster member added as a responder on all open/active calls
    if(myUnit()===cmLeadUnit()){
      (STATE.calls||[]).forEach(function(c){
        if((c.status==='open'||c.status==='active')&&!_cmLoggedCalls[c.id]&&(c.createdAt||0)>=((_cmState&&_cmState.startedAt)||0)){
          _cmLoggedCalls[c.id]=1; var tl=cleanLabel?cleanLabel(CALL_TYPE_LABELS[c.type]||c.type||''):(c.type||'');
          _cmAddLog('🔴 Call '+(c.callNum?('#'+c.callNum+' '):'')+tl+' — '+(c.town||'')+(c.caller?(' · '+c.caller):'')+(c.phone?(' · ☎ '+c.phone):''),'call');
        }
        if(!cmIsMissing()) return;
        if(c.status!=='open'&&c.status!=='active') return;
        var _lk=_cmState&&_cmState.linkedCallId; if(_lk?c.id!==_lk:!/missing/i.test(c.type||'')) return;   // only the search's own call, never an unrelated one
        var changed=false;
        cmMembers().forEach(function(mm){
          var u=U(mm.unit); c.responders=c.responders||[];
          if(_cmAutoRemoved[c.id+'|'+u]) return;
          if(c.responders.some(function(r){ return U(r.unit)===u; })) return;
          var m=(STATE.members||[]).find(function(x){ return U(x.unit||x.id)===u; });
          c.responders.push({ unit:u, name:mm.name||(m?((m.firstName||m.name||'')+' '+(m.lastName||'')).trim():''), time:Date.now(), status:'approved', approvedBy:myUnit(), approvedAt:Date.now(), viaCommand:true });
          changed=true;
        });
        if(changed){
          if(c.status!=='done'&&c.status!=='cancelled') c.status='active';
          try{ db().collection('calls').doc(String(c.id)).update({ responders:c.responders, status:c.status }); }catch(e){}
          try{ if(typeof save==='function') save(); if(typeof renderCalls==='function') renderCalls(); if(typeof renderHome==='function') renderHome(); }catch(e){}
        }
      });
    }
    _cmBuildSidebar();
  }

  // ── Sidebar ────────────────────────────────────────────────────────────────
  function _cmBuildSidebar(){
    var sb=document.getElementById('cmSidebar'); if(!sb) return;
    var mem=cmMembers().slice(), missing=cmIsMissing(), boss=cmAmAdmin()||myUnit()===cmLeadUnit();
    // Keep the reader's place: this is rebuilt on every location update.
    var old=document.getElementById('cmSideScroll'), keep=old?old.scrollTop:0;
    function rank(u){ return u===cmLeadUnit()?0:!_cmLive(u)?3:(!missing&&!_cmUnitOnCall(u))?1:2; }   // lead, free, busy, no signal
    mem.sort(function(a,b){ var x=U(a.unit), y=U(b.unit); return rank(x)-rank(y)||(parseInt(x)||0)-(parseInt(y)||0); });
    var pend=(boss||cmAmDispatcher())?_cmPendingAll():[];
    var pe=document.getElementById('cmPend'); if(pe) pe.innerHTML=(pend.length?('<div class="cmSec" style="color:#f59e0b;">✋ Want to respond ('+pend.length+')</div><div>'
            +pend.map(function(p){ var u=U(p.r.unit); return '<div style="display:flex;align-items:center;gap:8px;padding:8px 12px;border-bottom:1px solid rgba(255,255,255,.05);background:rgba(245,158,11,.08);"><span style="flex:1;min-width:0;font-size:13px;color:#fde68a;"><b style="color:#fbbf24;">BC-'+u+'</b> '+escapeHTML(p.r.name||'')+(p.call.callNum?(' · #'+p.call.callNum):'')+(p.r.eta?(' · '+escapeHTML(String(p.r.eta))+' min away'):'')+'</span><button onclick="cmApproveResp(\''+p.call.id+'\',\''+u+'\')" style="background:#16a34a;color:#fff;border:none;border-radius:8px;padding:9px 12px;font-size:12px;font-weight:800;cursor:pointer;">Approve</button><button onclick="cmRejectResp(\''+p.call.id+'\',\''+u+'\')" aria-label="Reject" style="background:#dc2626;color:#fff;border:none;border-radius:8px;padding:9px 12px;font-size:12px;font-weight:800;cursor:pointer;">✕</button></div>'; }).join('')+'</div>'):'');
    sb.innerHTML='<div id="cmSideScroll" style="flex:1;overflow-y:auto;">'
        +'<div class="cmSec"><span>Roster ('+mem.length+')'+(missing?' · check to show path':'')+'</span>'+((missing&&boss)?'<button class="cmLink" onclick="cmManageViewers()">👁 Watchers</button>':'')+'</div>'
        +'<div>'+mem.map(function(mm){ var u=U(mm.unit), col=_cmMemberColor(u,_cmLocs[u]);
            var cb=missing?('<input type="checkbox" onclick="event.stopPropagation();cmToggleBreadcrumb(\''+u+'\',this.checked)" '+(_cmBreadcrumbSel[u]?'checked':'')+' title="Show path on map" style="width:18px;height:18px;flex-shrink:0;cursor:pointer;">'):'';
            var rm=(boss&&u!==cmLeadUnit())?('<button onclick="event.stopPropagation();cmRemoveMember(\''+u+'\')" title="Remove from roster" style="flex-shrink:0;background:none;border:none;color:#64748b;font-size:15px;font-weight:800;cursor:pointer;padding:4px 6px;">✕</button>'):'';
            return '<div onclick="cmFocusMember(\''+u+'\')" style="display:flex;align-items:center;gap:9px;padding:8px 12px;cursor:pointer;border-bottom:1px solid rgba(255,255,255,.05);">'+cb+'<span style="width:9px;height:9px;border-radius:50%;background:'+col+';flex-shrink:0;"></span><span style="font-weight:800;color:'+col+';">BC-'+u+'</span><span style="color:#94a3b8;font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;">'+escapeHTML(mm.name||'')+'</span><span style="color:'+col+';font-size:12px;font-weight:700;flex-shrink:0;">'+_cmUnitStatus(u)+'</span>'+rm+'</div>';
          }).join('')+(mem.length?'':'<div style="padding:12px;color:#94a3b8;font-size:13px;">No members yet. Tap Members to add.</div>')+'</div>'
        +'<div class="cmSec"><span>Log</span><button class="cmLink" id="cmLogMore" onclick="cmToggleLog()"></button></div>'
        +'<div id="cmLogList"></div>'
      +'</div>';
    var sc=document.getElementById('cmSideScroll');
    _cmRenderLog(); if(sc&&keep) sc.scrollTop=keep;
  }
  var _cmLogAll=false;
  function cmToggleLog(){ _cmLogAll=!_cmLogAll; _cmRenderLog(); }
  function _cmRenderLog(){ var el=document.getElementById('cmLogList'); if(!el) return; var all=_cmLog||[], more=document.getElementById('cmLogMore'); if(more) more.textContent=all.length>8?(_cmLogAll?'Show less':'Show all '+all.length):''; el.innerHTML=(_cmLogAll?all:all.slice(0,8)).map(function(e){ var t=new Date(e.at||0).toLocaleTimeString('en-US',{hour:'numeric',minute:'2-digit'}); return '<div style="padding:6px 12px;font-size:12px;color:#cbd5e1;border-bottom:1px solid rgba(255,255,255,.04);"><span style="color:#64748b;">'+t+'</span> · '+_cmBoldCalls(escapeHTML(e.text||''))+'</div>'; }).join('')||'<div style="padding:8px 12px;color:#64748b;font-size:12px;">No events yet.</div>'; }

  function cmFocusMember(u){ var loc=_cmLocs[u]; if(loc&&_cmMap&&_cmMap._isGoogle){ _cmMap.panTo({lat:loc.lat,lng:loc.lng}); _cmMap.setZoom(16); } _cmMemberPopup(u); }
  function _cmMemberPopup(u){
    var mm=cmMembers().find(function(x){ return U(x.unit)===u; }); var loc=_cmLocs[u];
    var m=(STATE.members||[]).find(function(x){ return U(x.unit||x.id)===u; }); var phone=m&&m.phone?m.phone:'';
    var status=u===cmLeadUnit()?'Command Lead':(!loc||(Date.now()-(loc.at||0))>CM_STALE_MS?'No recent signal':(_cmUnitStatus(u)||'GPS live'));
    var when=loc&&loc.at?new Date(loc.at).toLocaleTimeString('en-US',{hour:'numeric',minute:'2-digit'}):'—';
    // Calls this member is currently on (kick-off targets)
    var onCalls=(STATE.calls||[]).filter(function(c){ return (c.status==='open'||c.status==='active')&&(c.responders||[]).some(function(r){ return U(r.unit)===u; }); });
    // Open/active calls the member is NOT on yet (assign targets)
    var openCalls=(STATE.calls||[]).filter(function(c){ return (c.status==='open'||c.status==='active')&&!(c.responders||[]).some(function(r){ return U(r.unit)===u; }); }).sort(function(a,b){ return (b.priority==='urgent'?1:0)-(a.priority==='urgent'?1:0); });
    function _clbl(c){ var tl=cleanLabel?cleanLabel(CALL_TYPE_LABELS[c.type]||c.type||''):(c.type||''); var st=String(c.address||'').replace(/\s*—?\s*📍.*$/,'').split(',')[0].trim(); return '#'+(c.callNum||'')+' '+tl+(st?(' · '+st):''); }
    var onHtml=onCalls.map(function(c){ return '<div style="display:flex;align-items:center;gap:8px;background:#f0fdf4;border:1px solid #bbf7d0;border-radius:9px;padding:8px 10px;margin-bottom:6px;"><span style="flex:1;min-width:0;font-size:12px;font-weight:700;color:#166534;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">'+escapeHTML(_clbl(c))+'</span><button onclick="cmRemoveResp(\''+c.id+'\',\''+u+'\')" style="flex-shrink:0;background:#fee2e2;color:#b91c1c;border:none;border-radius:7px;padding:7px 11px;font-size:12px;font-weight:800;cursor:pointer;">Remove</button></div>'; }).join('');
    var assignHtml=openCalls.slice(0,8).map(function(c){ var urg=c.priority==='urgent'; return '<div style="display:flex;align-items:center;gap:8px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:9px;padding:8px 10px;margin-bottom:6px;"><span style="flex:1;min-width:0;font-size:12px;font-weight:700;color:'+(urg?'#b91c1c':'#334155')+';white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">'+(urg?'🔴 ':'')+escapeHTML(_clbl(c))+'</span><button onclick="cmAssignUnitToCall(\''+c.id+'\',\''+u+'\')" style="flex-shrink:0;background:#e0e7ff;color:#3730a3;border:none;border-radius:7px;padding:7px 11px;font-size:12px;font-weight:800;cursor:pointer;">Assign</button></div>'; }).join('');
    var stale=!loc||(Date.now()-(loc.at||0))>CM_STALE_MS;
    _cmSheet('BC-'+u+(mm&&mm.name?' · '+escapeHTML(mm.name):''),
      '<div style="font-size:13px;color:#374151;margin-bottom:4px;">'+status+'</div><div style="font-size:12px;color:#6b7280;margin-bottom:14px;">Last update: '+when+'</div>'
      +((stale&&u!==cmLeadUnit())?'<button onclick="cmNudgeMember(\''+u+'\')" style="width:100%;background:#b45309;color:#fff;border:none;border-radius:10px;padding:12px;font-weight:800;margin-bottom:12px;cursor:pointer;">📍 Nudge to resume GPS</button>':'')
      +(phone?'<div style="display:flex;gap:8px;margin-bottom:16px;"><a href="tel:'+phone+'" style="flex:1;text-align:center;background:#065f46;color:#fff;text-decoration:none;border-radius:10px;padding:12px;font-weight:800;">📞 Call</a><a href="sms:'+phone+'" style="flex:1;text-align:center;background:#1e3a5f;color:#fff;text-decoration:none;border-radius:10px;padding:12px;font-weight:800;">💬 Text</a></div>':'<div style="color:#9ca3af;font-size:12px;margin-bottom:16px;">No phone on file</div>')
      +(onHtml?'<div style="font-size:11px;font-weight:800;color:#64748b;text-transform:uppercase;letter-spacing:.04em;margin-bottom:6px;">On call — tap to remove</div>'+onHtml:'')
      +'<div style="font-size:11px;font-weight:800;color:#64748b;text-transform:uppercase;letter-spacing:.04em;margin:12px 0 6px;">Assign to call</div>'
      +(assignHtml||'<div style="color:#9ca3af;font-size:12px;">No open calls to assign.</div>'));
  }
  // Push a member to reopen the app so their GPS stream (watchPosition + wake lock) resumes.
  function cmNudgeMember(u){
    u=U(u);
    try{
      sendPush({ target:'unit', unit:u, title:(cmIsMissing()?'🔍':'🎖️')+' Your location stopped', body:'Open the app to share it again. With 2 members, one keeps the app open and the other navigates.', url:'/cobc-dispatch/', urgent:false });
      _cmAddLog('📍 Nudged BC-'+u+' to resume GPS by BC-'+myUnit(),'roster');
      showToast('Nudge sent to BC-'+u);
    }catch(e){ showToast('Could not send nudge'); }
  }
  function _cmCallPopup(id){
    var c=(STATE.calls||[]).find(function(x){ return x.id===id; }); if(!c) return;
    _cmSelCall=id; _cmRenderCallRows();
    var ll=_cmCallLatLng(c); if(ll&&_cmMap&&_cmMap._isGoogle){ _cmMap.panTo(ll); if(_cmMap.getZoom()<14) _cmMap.setZoom(15); }
    var tl=_cmCallTypeLabel(c);
    var urgent=c.priority==='urgent';
    var t=c.createdAt?new Date(c.createdAt).toLocaleTimeString('en-US',{hour:'numeric',minute:'2-digit'}):'—';
    var durMin=c.createdAt?Math.round((Date.now()-c.createdAt)/60000):0;
    var loc=((cardTown?cardTown(c):(c.town||''))||'')+(c.address?(' · '+String(c.address).replace(/\s*—?\s*📍.*$/,'')):'');
    var nearest=_cmNearestIdle(id);
    function chip(label,v,color){ return '<div style="background:#f8fafc;border-radius:9px;padding:7px 9px;"><div style="font-size:9.5px;font-weight:800;color:#94a3b8;text-transform:uppercase;letter-spacing:.03em;">'+label+'</div><div style="font-size:13px;font-weight:700;color:'+(color||'#111827')+';margin-top:2px;">'+v+'</div></div>'; }
    var body='<div style="max-height:64vh;overflow-y:auto;-webkit-overflow-scrolling:touch;">';
    body+='<div style="display:grid;grid-template-columns:1fr 1fr;gap:7px;margin-bottom:12px;">'
      +chip('Status',(c.status==='active'?'Active':'Open'),c.status==='active'?'#16a34a':'#d97706')
      +chip('Priority',urgent?'URGENT':'Normal',urgent?'#dc2626':'#111827')
      +chip('Dispatched',t)
      +chip('Elapsed',durMin+' min')
      +chip('Dispatcher',c.createdBy?('BC-'+U(c.createdBy)):'—')
      +chip('Responding',((c.responders||[]).length)+' units')
    +'</div>';
    body+='<div style="font-size:12px;color:#374151;margin-bottom:12px;"><b>📍 </b>'+escapeHTML(loc||'No location')+'</div>';
    if(c.phone) body+='<a href="tel:'+c.phone+'" style="display:flex;align-items:center;gap:8px;background:#ecfdf5;border:1px solid #a7f3d0;border-radius:9px;padding:10px 12px;margin-bottom:12px;text-decoration:none;"><span style="font-size:16px;">📞</span><div style="min-width:0;"><div style="font-size:10px;font-weight:800;color:#059669;text-transform:uppercase;letter-spacing:.04em;">Caller</div><div style="font-size:14px;font-weight:800;color:#065f46;">'+escapeHTML(((c.callerName||c.caller)?(c.callerName||c.caller)+' · ':'')+c.phone)+'</div></div></a>';
    if(c.notes) body+='<div style="background:#fffbeb;border:1px solid #fde68a;border-radius:9px;padding:9px 11px;font-size:12.5px;color:#78350f;margin-bottom:12px;">📝 '+escapeHTML(c.notes)+'</div>';
    var resp=(c.responders||[]);
    body+='<div style="font-size:11px;font-weight:800;color:#94a3b8;text-transform:uppercase;letter-spacing:.05em;margin-bottom:6px;">Responding members ('+resp.length+')</div>';
    body+= resp.length? resp.map(function(r){
      var u=U(r.unit); var when=(r.approvedAt||r.time)?new Date(r.approvedAt||r.time).toLocaleTimeString('en-US',{hour:'numeric',minute:'2-digit'}):'';
      var badge=r.status==='pending'?'<span style="font-size:9px;font-weight:800;background:#fef3c7;color:#92400e;border-radius:5px;padding:2px 5px;">PENDING</span>':'<span style="font-size:9px;font-weight:800;background:#dcfce7;color:#166534;border-radius:5px;padding:2px 5px;">ON CALL</span>';
      var l2=_cmLocs[u]; var live=l2&&(Date.now()-(l2.at||0))<CM_STALE_MS;
      var mrec=(STATE.members||[]).find(function(x){ return U(x.unit||x.id)===u; }); var ph=(mrec&&mrec.phone)?mrec.phone:(r.phone||'');
      return '<div style="display:flex;align-items:center;gap:8px;padding:8px 0;border-bottom:1px solid #f1f5f9;">'
        +'<span title="'+(live?'GPS live':'no signal')+'" style="width:8px;height:8px;border-radius:50%;background:'+(live?'#22c55e':'#cbd5e1')+';flex-shrink:0;"></span>'
        +'<span onclick="cmCallResp(\''+u+'\')" style="font-weight:800;color:#1a3a5c;font-size:13px;'+(ph?'cursor:pointer;text-decoration:underline;text-decoration-color:#cbd5e1;text-underline-offset:2px;':'')+'">BC-'+u+'</span>'
        +'<span onclick="cmCallResp(\''+u+'\')" style="color:#64748b;font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;'+(ph?'cursor:pointer;':'')+'">'+escapeHTML(r.name||'')+'</span>'
        +badge+(r.eta?'<span style="font-size:11px;color:#64748b;">'+r.eta+'m</span>':'')+(when?'<span style="font-size:11px;color:#94a3b8;">'+when+'</span>':'')
        +(ph?'<a href="tel:'+ph+'" onclick="event.stopPropagation()" title="Call BC-'+u+'" style="flex-shrink:0;text-decoration:none;font-size:15px;padding:0 2px;">📞</a>':'')
        +'<button onclick="cmRemoveResp(\''+id+'\',\''+u+'\')" title="Take off call" style="flex-shrink:0;background:#fef2f2;color:#b91c1c;border:1px solid #fecaca;border-radius:6px;width:24px;height:24px;font-size:13px;font-weight:800;cursor:pointer;line-height:1;">✕</button>'
      +'</div>';
    }).join(''):'<div style="color:#9ca3af;font-size:12px;padding:4px 0 8px;">No responders yet.</div>';
    var pend=(c.pendingResponders||[]);
    if(pend.length){
      body+='<div style="font-size:11px;font-weight:800;color:#b45309;text-transform:uppercase;letter-spacing:.05em;margin:14px 0 6px;">⏳ Pending approval ('+pend.length+')</div>';
      body+=pend.map(function(r){ var u=U(r.unit); return '<div style="background:#fffbeb;border:1px solid #fde68a;border-radius:9px;padding:8px 10px;margin-bottom:6px;">'
        +'<div style="display:flex;align-items:center;gap:8px;margin-bottom:7px;"><span style="font-weight:800;color:#92400e;font-size:13px;">BC-'+u+'</span><span style="color:#78350f;font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;">'+escapeHTML(r.name||'')+'</span>'+(r.eta?'<span style="font-size:11px;color:#92400e;">ETA '+r.eta+'m</span>':'')+'</div>'
        +'<div style="display:flex;gap:6px;"><button onclick="cmApproveResp(\''+c.id+'\',\''+u+'\')" style="flex:1;background:#16a34a;color:#fff;border:none;border-radius:8px;padding:9px;font-size:12px;font-weight:800;cursor:pointer;">✓ Approve</button><button onclick="cmRejectResp(\''+c.id+'\',\''+u+'\')" style="flex:1;background:#dc2626;color:#fff;border:none;border-radius:8px;padding:9px;font-size:12px;font-weight:800;cursor:pointer;">✕ Reject</button></div>'
      +'</div>'; }).join('');
    }
    var lg=(STATE.callLog||[]).filter(function(e){ return e.callId===c.id; }).slice(-12);
    body+='<div style="font-size:11px;font-weight:800;color:#94a3b8;text-transform:uppercase;letter-spacing:.05em;margin:14px 0 6px;">Timeline</div>';
    body+= lg.length? lg.map(function(e){ var tt=new Date(e.ts||0).toLocaleTimeString('en-US',{hour:'numeric',minute:'2-digit'}); return '<div style="font-size:12px;color:#334155;padding:4px 0;border-bottom:1px solid #f5f5f5;"><span style="color:#94a3b8;">'+tt+'</span> · '+escapeHTML(_cmLogLabel(e))+'</div>'; }).join(''):'<div style="color:#9ca3af;font-size:12px;">No timeline events recorded.</div>';
    body+='<div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:14px;">';
    if(nearest) body+='<button onclick="cmAssignNearest(\''+id+'\')" style="grid-column:1/-1;background:#b45309;color:#fff;border:none;border-radius:10px;padding:12px;font-weight:800;font-size:13px;cursor:pointer;">⚡ Assign nearest idle → BC-'+nearest.unit+' ('+nearest.miles.toFixed(1)+' mi)</button>';
    body+='<button onclick="cmAssignMember(\''+id+'\')" style="background:#1e3a5f;color:#fff;border:none;border-radius:10px;padding:12px;font-weight:800;font-size:13px;cursor:pointer;">👥 Assign member</button>';
    body+='<button onclick="cmEscalate(\''+id+'\')" style="background:'+(urgent?'#475569':'#dc2626')+';color:#fff;border:none;border-radius:10px;padding:12px;font-weight:800;font-size:13px;cursor:pointer;">'+(urgent?'Make normal':'🚨 Make urgent')+'</button>';
    body+='<button onclick="cmClearCall(\''+id+'\')" style="background:#7c3aed;color:#fff;border:none;border-radius:10px;padding:12px;font-weight:800;font-size:13px;cursor:pointer;">✓ Complete</button>';
    body+='<button onclick="cmCancelCallCmd(\''+id+'\')" style="background:#334155;color:#fff;border:none;border-radius:10px;padding:12px;font-weight:800;font-size:13px;cursor:pointer;">✕ Cancel call</button>';
    body+='</div></div>';
    _cmSheet((urgent?'🚨 ':'')+'Call #'+(c.callNum||'—')+' · '+escapeHTML(tl), body);
  }
  function _cmSheet(title,bodyHtml){
    var old=document.getElementById('cmSheet'); if(old) old.remove();
    var ov=document.createElement('div'); ov.id='cmSheet'; ov.style.cssText='position:fixed;inset:0;z-index:10060;background:rgba(0,0,0,.5);display:flex;align-items:flex-end;justify-content:center;';
    ov.onclick=function(e){ if(e.target===ov) ov.remove(); };
    ov.innerHTML='<div style="background:#fff;border-radius:18px 18px 0 0;max-width:440px;width:100%;max-height:92vh;overflow-y:auto;-webkit-overflow-scrolling:touch;box-sizing:border-box;padding:18px 18px calc(18px + env(safe-area-inset-bottom));"><div style="font-size:16px;font-weight:800;color:#111827;margin-bottom:10px;">'+title+'</div>'+bodyHtml+'<button onclick="document.getElementById(\'cmSheet\').remove()" style="width:100%;margin-top:12px;background:transparent;border:none;color:#6b7280;font-size:14px;font-weight:700;padding:8px;cursor:pointer;">Close</button></div>';
    document.body.appendChild(ov);
  }
  function _miles(a,b){ var R=3959,dLat=(b.lat-a.lat)*Math.PI/180,dLng=(b.lng-a.lng)*Math.PI/180,la=a.lat*Math.PI/180,lb=b.lat*Math.PI/180; var h=Math.sin(dLat/2)*Math.sin(dLat/2)+Math.cos(la)*Math.cos(lb)*Math.sin(dLng/2)*Math.sin(dLng/2); return R*2*Math.atan2(Math.sqrt(h),Math.sqrt(1-h)); }
  function _cmNearestIdle(callId){
    var c=(STATE.calls||[]).find(function(x){ return x.id===callId; }); if(!c) return null;
    var ll=_cmCallLatLng(c); if(!ll) return null; var best=null;
    cmMembers().forEach(function(mm){ var u=U(mm.unit); var loc=_cmLocs[u]; if(!loc||(Date.now()-(loc.at||0))>CM_STALE_MS) return; if(u===cmLeadUnit()) return; if(_cmUnitOnCall(u)) return; var mi=_miles(ll,{lat:loc.lat,lng:loc.lng}); if(!best||mi<best.miles) best={unit:u,miles:mi}; });
    return best;
  }
  function cmAssignNearest(callId){
    var n=_cmNearestIdle(callId); if(!n){ showToast('No available unit to assign'); return; }
    var c=(STATE.calls||[]).find(function(x){ return x.id===callId; }); if(!c) return;
    var m=(STATE.members||[]).find(function(x){ return U(x.unit||x.id)===n.unit; });
    c.responders=c.responders||[]; if(c.responders.some(function(r){ return U(r.unit)===n.unit; })){ showToast('BC-'+n.unit+' already on this call'); var sh=document.getElementById('cmSheet'); if(sh) sh.remove(); return; }
    c.responders.push({ unit:n.unit, name:m?((m.firstName||m.name||'')+' '+(m.lastName||'')).trim():'', time:Date.now(), status:'approved', approvedBy:myUnit(), approvedAt:Date.now(), viaCommand:true });
    if(c.status!=='done'&&c.status!=='cancelled') c.status='active';   // flip to active like the normal assign flow
    try{ db().collection('calls').doc(String(c.id)).update({ responders:c.responders, status:c.status }); }catch(e){}
    try{ if(typeof save==='function') save(); if(typeof renderCalls==='function') renderCalls(); if(typeof renderHome==='function') renderHome(); }catch(e){}
    try{ if(!cmIsMissing()){ _cmBuildStats(); _cmRenderCallRows(); } }catch(e){}
    // ONE alert each: the assigned unit gets its own wording, everyone else "BC-x on Call #" (Dec 16 2026)
    try{ sendPush({ target:'all', title:'BC-'+n.unit+' on Call #'+(c.callNum||''), body:[_nType(c), c.town].filter(Boolean).join(', '), always:[n.unit], personal:{ units:[n.unit], title:'🎖️ You\'re assigned · Call #'+(c.callNum||''), body:_nWhat(c) }, url:'/cobc-dispatch/?page=dispatch', callId:c.id }); }catch(e){}
    _cmAddLog('➡️ BC-'+n.unit+' assigned to call '+(c.callNum?('#'+c.callNum):'')+' ('+n.miles.toFixed(1)+' mi)','assign');
    showToast('Assigned BC-'+n.unit); var s=document.getElementById('cmSheet'); if(s) s.remove();
  }
  // Assign a SPECIFIC unit to a call (from the member map popup)
  function cmAssignUnitToCall(callId,unit){
    unit=U(unit);
    var c=(STATE.calls||[]).find(function(x){ return x.id===callId; }); if(!c) return;
    var m=(STATE.members||[]).find(function(x){ return U(x.unit||x.id)===unit; });
    c.responders=c.responders||[];
    if(c.responders.some(function(r){ return U(r.unit)===unit; })){ showToast('BC-'+unit+' already on this call'); return; }
    c.responders.push({ unit:unit, name:m?((m.firstName||m.name||'')+' '+(m.lastName||'')).trim():'', time:Date.now(), status:'approved', approvedBy:myUnit(), approvedAt:Date.now(), viaCommand:true });
    if(c.status!=='done'&&c.status!=='cancelled') c.status='active';
    try{ db().collection('calls').doc(String(c.id)).update({ responders:c.responders, status:c.status }); }catch(e){}
    try{ if(typeof save==='function') save(); if(typeof renderCalls==='function') renderCalls(); if(typeof renderHome==='function') renderHome(); }catch(e){}
    try{ if(!cmIsMissing()){ _cmBuildStats(); _cmRenderCallRows(); } }catch(e){}
    try{ sendPush({ target:'all', title:'BC-'+unit+' on Call #'+(c.callNum||''), body:[_nType(c), c.town].filter(Boolean).join(', '), always:[unit], personal:{ units:[unit], title:'🎖️ You\'re assigned · Call #'+(c.callNum||''), body:_nWhat(c) }, url:'/cobc-dispatch/?page=dispatch', callId:c.id }); }catch(e){}
    _cmAddLog('➡️ BC-'+unit+' assigned to call '+(c.callNum?('#'+c.callNum):'')+' by BC-'+myUnit(),'assign');
    showToast('Assigned BC-'+unit); setTimeout(function(){ _cmMemberPopup(unit); },300);
  }
  // Assign / approve / reject — reuse the app's REAL dispatcher flows so every change
  // shows on the normal Open Calls cards for all members (push + WA fire from there).
  function _cmRaise(id){ var m=document.getElementById(id); if(m){ m.style.zIndex='9800'; } return m; }
  function cmNewCall(){ _cmRaise('newCallModal'); try{ if(typeof showModal==='function') showModal('newCallModal'); else { var m=document.getElementById('newCallModal'); if(m) m.classList.remove('hidden'); } }catch(e){ showToast('New call unavailable'); } }
  function cmAssignMember(callId){ var s=document.getElementById('cmSheet'); if(s) s.remove(); _cmRaise('radioModal'); try{ if(typeof openRadioModal==='function'){ openRadioModal(callId); } else { showToast('Assign unavailable'); } }catch(e){ showToast('Assign unavailable'); } }
  function cmApproveResp(callId,unit){ try{ if(typeof approveResponder==='function') approveResponder(callId,U(unit)); }catch(e){} _cmAddLog('✔️ Approved BC-'+U(unit)+' on call by BC-'+myUnit(),'assign'); setTimeout(function(){ _cmRenderCallRows(); _cmBuildSidebar(); if(document.getElementById('cmSheet')) _cmCallPopup(callId); },350); }
  function cmRejectResp(callId,unit){ try{ if(typeof rejectResponder==='function') rejectResponder(callId,U(unit)); }catch(e){} _cmAddLog('✖️ Rejected BC-'+U(unit)+' on call by BC-'+myUnit(),'assign'); setTimeout(function(){ _cmRenderCallRows(); _cmBuildSidebar(); if(document.getElementById('cmSheet')) _cmCallPopup(callId); },350); }

  // ── Add members mid-op (click-to-toggle, robust) ────────────────────────────
  function cmAddMembers(){
    _cmPick={};
    var have={}; cmMembers().forEach(function(m){ have[U(m.unit)]=1; });
    var members=(STATE.members||[]).filter(function(m){ return !have[U(m.unit||m.id)]; }).sort(function(a,b){ return (parseInt(U(a.unit||a.id))||0)-(parseInt(U(b.unit||b.id))||0); });
    var body='<input id="cmAddSearch" placeholder="Filter…" oninput="cmFilterAdd(this.value)" style="width:100%;padding:9px 11px;border:1.5px solid #ddd;border-radius:9px;font-size:14px;margin-bottom:10px;box-sizing:border-box;"/>'
      +'<div id="cmAddPick" style="max-height:38vh;overflow-y:auto;-webkit-overflow-scrolling:touch;">'+(members.map(function(m){ var u=U(m.unit||m.id); var nm=((m.firstName||m.name||'')+' '+(m.lastName||'')).trim();
        return '<div class="cmAddRow" data-u="'+u+'" data-n="'+escapeHTML(nm.toLowerCase())+'" onclick="cmTogglePick(\''+u+'\',this)" style="display:flex;align-items:center;gap:10px;padding:10px 8px;border-bottom:1px solid #f2f2f2;cursor:pointer;border-radius:8px;"><span class="cmChk" style="width:20px;height:20px;border-radius:6px;border:2px solid #cbd5e1;display:flex;align-items:center;justify-content:center;font-size:13px;color:#fff;flex-shrink:0;"></span><span style="font-weight:700;color:#1a3a5c;">BC-'+u+'</span><span style="color:#666;font-size:13px;">'+escapeHTML(nm)+'</span></div>';
      }).join('')||'<div style="color:#9ca3af;padding:8px;">Everyone is already added.</div>')+'</div>'
      +'<button onclick="cmConfirmAdd()" style="width:100%;margin-top:12px;background:#1e3a5f;color:#fff;border:none;border-radius:10px;padding:15px;font-weight:800;font-size:15px;cursor:pointer;">＋ Add to roster <span id="cmPickCount"></span></button>';
    _cmSheet('Add members', body);
  }
  function cmFilterAdd(q){ q=(q||'').toLowerCase().trim(); document.querySelectorAll('#cmAddPick .cmAddRow').forEach(function(el){ var hit=!q||el.dataset.u.indexOf(q)>=0||(el.dataset.n||'').indexOf(q)>=0; el.style.display=hit?'flex':'none'; }); }
  function cmConfirmAdd(){
    var picked=Object.keys(_cmPick); if(!picked.length){ showToast('Tap members to select'); return; }
    var mem=(STATE.members||[]); var add=picked.map(function(u){ var m=mem.find(function(x){ return U(x.unit||x.id)===u; }); return { unit:u, name:m?((m.firstName||m.name||'')+' '+(m.lastName||'')).trim():'' }; });
    var next=cmMembers().concat(add);
    _cmRosterChange(add, []).then(function(saved){
      if(_cmState) _cmState.members=saved;   // the snapshot reconciles too
      _cmAddLog('➕ Added '+add.map(function(a){ return 'BC-'+a.unit; }).join(', '),'roster');
      add.forEach(function(a){ try{ sendPush({ target:'unit', unit:a.unit, title:(cmIsMissing()?'🔍 You\'re on the search':'🎖️ You\'re on the command team'), body:'Location sharing is on. Open the app.', url:'/cobc-dispatch/?page=dispatch', urgent:'true' }); }catch(e){} });
      var s=document.getElementById('cmSheet'); if(s) s.remove(); _cmPick={}; _cmBuildSidebar(); showToast('Added '+add.length);
    }).catch(function(e){ console.warn('[command] add members failed',e); showToast('Could not add — '+((e&&e.code)||'error')); });
  }

  // ── Watchers: extra view-only access beyond admins + on-duty dispatchers ──────────────
  // Admins & on-duty dispatchers can ALWAYS watch. Here the admin/lead grants extra
  // people view access to the live op. Watchers see the map & calls but do NOT share GPS.
  function cmManageViewers(){
    if(!(cmAmAdmin()||myUnit()===cmLeadUnit())){ showToast('Admins or lead only'); return; }
    _cmPick={};
    var have={}; cmViewers().forEach(function(v){ have[U(v.unit)]=1; });
    var onduty=[]; try{ onduty=(_onDutyDispatchUnits()||[]).map(U); }catch(e){}
    var pickable=(STATE.members||[]).filter(function(m){ return !have[U(m.unit||m.id)]; }).sort(function(a,b){ return (parseInt(U(a.unit||a.id))||0)-(parseInt(U(b.unit||b.id))||0); });
    var curHtml=cmViewers().length? cmViewers().map(function(v){ var u=U(v.unit); return '<div style="display:flex;align-items:center;gap:9px;padding:8px 10px;border-bottom:1px solid #f2f2f2;"><span style="width:9px;height:9px;border-radius:50%;background:#0e7490;flex-shrink:0;"></span><span style="font-weight:800;color:#1a3a5c;">BC-'+u+'</span><span style="color:#666;font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;">'+escapeHTML(v.name||'')+'</span><button onclick="cmRemoveViewer(\''+u+'\')" style="background:#fee2e2;color:#b91c1c;border:none;border-radius:7px;padding:5px 10px;font-size:12px;font-weight:800;cursor:pointer;flex-shrink:0;">Remove</button></div>'; }).join('') : '<div style="color:#9ca3af;font-size:12px;padding:10px;">No extra watchers added yet.</div>';
    var ondutyChips=onduty.length? onduty.map(function(u){ return '<span style="display:inline-block;background:#eef2ff;color:#3730a3;border-radius:20px;padding:3px 10px;font-size:12px;font-weight:700;margin:0 4px 4px 0;">BC-'+u+'</span>'; }).join('') : '<span style="color:#9ca3af;font-size:12px;">none on duty right now</span>';
    var body=''
      +'<div style="background:#f0fdfa;border:1px solid #99f6e4;border-radius:10px;padding:10px 12px;margin-bottom:14px;font-size:12px;color:#0f766e;line-height:1.5;">Admins and on-duty dispatchers can always watch. Add anyone else below — watchers see the live map &amp; calls but don\'t share their location.</div>'
      +'<div style="font-size:11px;font-weight:800;color:#64748b;text-transform:uppercase;letter-spacing:.04em;margin-bottom:6px;">Always watching</div>'
      +'<div style="margin-bottom:16px;">'+ondutyChips+'</div>'
      +'<div style="font-size:11px;font-weight:800;color:#64748b;text-transform:uppercase;letter-spacing:.04em;margin-bottom:6px;">Added watchers</div>'
      +'<div style="margin-bottom:16px;border:1px solid #eef2f7;border-radius:10px;overflow:hidden;">'+curHtml+'</div>'
      +'<div style="font-size:11px;font-weight:800;color:#64748b;text-transform:uppercase;letter-spacing:.04em;margin-bottom:6px;">Add watchers</div>'
      +'<input placeholder="Filter…" oninput="cmFilterViewers(this.value)" style="width:100%;padding:9px 11px;border:1.5px solid #ddd;border-radius:9px;font-size:14px;margin-bottom:8px;box-sizing:border-box;"/>'
      +'<div id="cmVwPick" style="max-height:32vh;overflow-y:auto;-webkit-overflow-scrolling:touch;">'+(pickable.map(function(m){ var u=U(m.unit||m.id); var nm=((m.firstName||m.name||'')+' '+(m.lastName||'')).trim(); return '<div class="cmVwRow" data-u="'+u+'" data-n="'+escapeHTML(nm.toLowerCase())+'" onclick="cmTogglePick(\''+u+'\',this)" style="display:flex;align-items:center;gap:10px;padding:10px 8px;border-bottom:1px solid #f2f2f2;cursor:pointer;border-radius:8px;"><span class="cmChk" style="width:20px;height:20px;border-radius:6px;border:2px solid #cbd5e1;display:flex;align-items:center;justify-content:center;font-size:13px;color:#fff;flex-shrink:0;"></span><span style="font-weight:700;color:#1a3a5c;">BC-'+u+'</span><span style="color:#666;font-size:13px;">'+escapeHTML(nm)+'</span></div>'; }).join('')||'<div style="color:#9ca3af;padding:8px;">No members to add.</div>')+'</div>'
      +'<button onclick="cmConfirmViewers()" style="position:sticky;bottom:0;width:100%;margin-top:12px;background:#0e7490;color:#fff;border:none;border-radius:10px;padding:15px;font-weight:800;font-size:15px;cursor:pointer;box-shadow:0 -6px 12px rgba(255,255,255,.9);">＋ Add as watchers <span id="cmPickCount"></span></button>';
    _cmSheet('👁 Watchers', body);
  }
  function cmFilterViewers(q){ q=(q||'').toLowerCase().trim(); document.querySelectorAll('#cmVwPick .cmVwRow').forEach(function(el){ var hit=!q||el.dataset.u.indexOf(q)>=0||(el.dataset.n||'').indexOf(q)>=0; el.style.display=hit?'flex':'none'; }); }
  function cmConfirmViewers(){
    var picked=Object.keys(_cmPick); if(!picked.length){ showToast('Tap members to select'); return; }
    var mem=(STATE.members||[]); var add=picked.map(function(u){ var m=mem.find(function(x){ return U(x.unit||x.id)===u; }); return { unit:u, name:m?((m.firstName||m.name||'')+' '+(m.lastName||'')).trim():'', addedBy:myUnit(), at:Date.now() }; });
    db().collection('config').doc('commandMode').update({ viewers:cmViewers().concat(add) }).then(function(){
      _cmAddLog('👁 Added watcher'+(add.length>1?'s':'')+' '+add.map(function(a){ return 'BC-'+a.unit; }).join(', '),'roster');
      add.forEach(function(a){ try{ sendPush({ target:'unit', unit:a.unit, title:(cmIsMissing()?'🔍 You can watch the search':'🎖️ You can watch the command center'), body:'Open the app → Settings.', url:'/cobc-dispatch/?page=more', urgent:'false' }); }catch(e){} });
      _cmPick={}; showToast('Added '+add.length+' watcher'+(add.length>1?'s':'')); cmManageViewers();
    }).catch(function(){ showToast('Could not add'); });
  }
  function cmRemoveViewer(u){
    db().collection('config').doc('commandMode').update({ viewers:cmViewers().filter(function(v){ return U(v.unit)!==U(u); }) }).then(function(){ _cmAddLog('👁 Removed watcher BC-'+U(u),'roster'); showToast('Removed'); cmManageViewers(); }).catch(function(){ showToast('Could not remove'); });
  }

  // ── Broadcast ───────────────────────────────────────────────────────────────
  function cmBroadcast(){
    _cmSheet('📣 Broadcast','<div style="font-size:13px;color:#475569;margin-bottom:10px;">Sends an alert to the '+cmMembers().length+' members on the roster, and posts in the WhatsApp group.</div>'
      +'<textarea id="cmBcText" rows="3" placeholder="Type your message…" style="width:100%;padding:11px;border:1.5px solid #ddd;border-radius:9px;font-size:16px;margin-bottom:12px;box-sizing:border-box;resize:vertical;"></textarea>'
      +'<button onclick="cmSendBroadcast()" style="width:100%;background:#065f46;color:#fff;border:none;border-radius:10px;padding:14px;font-weight:800;font-size:15px;cursor:pointer;">Send to everyone</button>');
    setTimeout(function(){ var i=document.getElementById('cmBcText'); if(i) i.focus(); },30);
  }
  function cmSendBroadcast(){ var i=document.getElementById('cmBcText'), msg=i?(i.value||'').trim():''; if(!msg){ showToast('Type a message first'); return; }
    var sh=document.getElementById('cmSheet'); if(sh) sh.remove();
    cmMembers().forEach(function(mm){ try{ sendPush({ target:'unit', unit:U(mm.unit), title:(cmIsMissing()?'🔍 Search':'🎖️ Command'), body:msg, url:'/cobc-dispatch/?page=dispatch', urgent:'true' }); }catch(e){} }); try{ sendWA({ target:'all', message:(cmIsMissing()?'🔍 SEARCH: ':'🎖️ COMMAND: ')+msg }); }catch(e){} _cmAddLog('📣 Broadcast: '+msg,'broadcast'); showToast('📣 Sent'); }

  // ── End + incident report + Command Center Logs ─────────────────────────────
  function _cmOpCalls(start){ var s=start||0; return (STATE.calls||[]).filter(function(c){ if(!c) return false; return (c.createdAt&&c.createdAt>=s)||(c.completedAt&&c.completedAt>=s)||(c.status==='active'||c.status==='open'); }).sort(function(a,b){ return (a.createdAt||0)-(b.createdAt||0); }); }
  function cmLogExternal(text,channel){ try{ if(cmIsActive()) _cmAddLog(String(text||''),'status',channel||'note'); }catch(e){} }
  // Called from the normal Dispatch tab when a call is completed while a command op
  // is running: log it to the command Notes, then prompt dispatch for a closing note.
  function cmExternalComplete(callId){
    if(!cmIsActive()) return;
    var c=(STATE.calls||[]).find(function(x){ return x.id===callId; }); if(!c) return;
    if(_cmClosedHandled[callId]) return; _cmClosedHandled[callId]=1;
    var verb=(c.status==='cancelled')?'cancelled':'completed';
    try{ _cmAddLog('✅ Call #'+(c.callNum||'')+' '+verb+' in Dispatch — by BC-'+myUnit(),'status','note'); }catch(e){}
    try{ _cmCloseNotePrompt(callId); }catch(e){}
  }
  // Privacy (Nov 2026): a missing person's name and photos are never kept after the search.
  // Archives, the linked call and the settings record keep only "name withheld" + age.
  function _cmSubjectNames(){
    var s=(_cmState&&_cmState.subject)||{}; var n=String(s.name||'').trim(); if(!n||/^unknown$/i.test(n)) return [];
    var parts=[n].concat(n.split(/\s+/).filter(function(w){ return w.length>=3; }));
    return parts.sort(function(a,b){ return b.length-a.length; });
  }
  function _cmScrub(text){
    var t=String(text||''); _cmSubjectNames().forEach(function(n){
      var re=new RegExp(n.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),'gi'); t=t.replace(re,'[name withheld]'); });
    return t.replace(/(\[name withheld\]\s*)+/g,'[name withheld] ');
  }
  function _cmPrivateSubject(){
    var s=(_cmState&&_cmState.subject)||null; if(!s) return null;
    return { nameWithheld:true, age:s.age||'' };
  }
  function _cmReportText(redact){
    var t=cmIsMissing()?'Missing Person Search':'Command Operation';
    var start=(_cmState&&_cmState.startedAt)||null, end=Date.now();
    var dur=start?Math.round((end-start)/60000):0;
    var fmt=function(ms){ return ms?new Date(ms).toLocaleString('en-US',{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'}):'—'; };
    var lines=[];
    lines.push(t.toUpperCase()+' — INCIDENT REPORT');
    lines.push('Lead: BC-'+cmLeadUnit()+((_cmState&&_cmState.leadName)?(' ('+_cmState.leadName+')'):''));
    lines.push('Start: '+fmt(start));
    lines.push('End:   '+fmt(end)+'  ('+dur+' min)');
    var mem=cmMembers().map(function(m){ return 'BC-'+U(m.unit); }).join(', ');
    lines.push('Members ('+cmMembers().length+'): '+(mem||'none'));
    if(cmIsMissing()&&_cmState&&_cmState.subject){ var s=_cmState.subject; lines.push('Subject: '+(redact?'name withheld (private)':(s.name||'Unknown'))+(s.age?(', '+s.age):'')); }
    var opCalls=_cmOpCalls(start);
    if(opCalls.length){
      lines.push('');
      lines.push('— CALLS HANDLED ('+opCalls.length+') —');
      opCalls.forEach(function(c){
        var tl=_cmCallTypeLabel(c);
        var loc=cleanLabel((c.town||'')+(c.address?(' '+String(c.address).replace(/\s*—?\s*📍.*$/,'')):''));
        var st=(c.status==='done')?'COMPLETED':(c.status==='cancelled')?'CANCELLED':(c.status||'open').toUpperCase();
        var resp=(c.responders||[]).map(function(r){ return 'BC-'+U(r.unit); }).join(', ')||'none';
        var dur=(c.completedAt&&c.createdAt)?('  ('+Math.round((c.completedAt-c.createdAt)/60000)+' min)'):'';
        lines.push('#'+(c.callNum||'—')+'  '+tl+'  ['+st+']'+dur);
        lines.push('   '+(loc||'no location'));
        lines.push('   Responders: '+resp);
        if(c.notes) lines.push('   Notes: '+cleanLabel(c.notes));
      });
    }
    lines.push('');
    lines.push('— LOG —');
    var log=(_cmLog||[]).slice().sort(function(a,b){ return (a.at||0)-(b.at||0); });
    log.forEach(function(e){ var tm=new Date(e.at||0).toLocaleTimeString('en-US',{hour:'numeric',minute:'2-digit'}); var ch=(e.channel==='dispatch')?'[DISPATCH] ':(e.channel==='members')?'[MEMBERS] ':''; lines.push(tm+'  '+ch+cleanLabel(e.text||'')+(e.by?('  (BC-'+U(e.by)+')'):'')); });
    if(!log.length) lines.push('(no entries)');
    return redact&&cmIsMissing() ? _cmScrub(lines.join('\n')) : lines.join('\n');
  }
  function _cmHistText(v){ if(v&&v.reportText) return v.reportText; var lines=[]; (v.log||[]).slice().sort(function(a,b){ return (a.at||0)-(b.at||0); }).forEach(function(e){ var tm=new Date(e.at||0).toLocaleTimeString('en-US',{hour:'numeric',minute:'2-digit'}); lines.push(tm+'  '+cleanLabel(e.text||'')); }); return lines.join('\n')||'(no log)'; }
  function _cmSaveHistory(cb){
    var start=(_cmState&&_cmState.startedAt)||null;
    var title=(cmIsMissing()?'Missing Person Search':'Command Operation')+' · '+(start?new Date(start).toLocaleDateString('en-US',{month:'short',day:'numeric'}):new Date().toLocaleDateString('en-US',{month:'short',day:'numeric'}));
    var _opCallsSnap=_cmOpCalls(start).map(function(c){ return { callNum:c.callNum||'', type:c.type||'', typeLabel:_cmCallTypeLabel(c), town:c.town||'', address:String(c.address||'').replace(/\s*—?\s*📍.*$/,''), status:c.status||'open', createdAt:c.createdAt||null, completedAt:c.completedAt||null, notes:(cmIsMissing()?_cmScrub(c.notes||''):(c.notes||'')), responders:(c.responders||[]).map(function(r){ return 'BC-'+U(r.unit); }) }; });
    var summary={ type:cmType(), title:title, startedAt:start, endedAt:Date.now(), leadUnit:cmLeadUnit(), leadName:(_cmState&&_cmState.leadName)||'', members:cmMembers(), calls:_opCallsSnap, mapImage:(cmIsMissing()?_cmStaticMapURL():null), subject:(cmIsMissing()?_cmPrivateSubject():((_cmState&&_cmState.subject)||null)), sectors:(_cmState&&_cmState.sectors)||[], grid:(_cmState&&_cmState.grid)||[], linkedCallId:(_cmState&&_cmState.linkedCallId)||null, log:(cmIsMissing()?(_cmLog||[]).slice(0,500).map(function(e){ var o={}; for(var k in e){ if(k!=='photo') o[k]=e[k]; } o.text=_cmScrub(o.text); if(e.photo) o.text=(o.text||'')+' (photo removed for privacy)'; return o; }):(_cmLog||[]).slice(0,500)), reportText:_cmReportText(true), endedBy:myUnit(), savedAt:Date.now() };
    try{ db().collection('commandHistory').add(summary).then(function(ref){ if(cb) cb(ref); }).catch(function(){ if(cb) cb(null); }); }catch(e){ if(cb) cb(null); }
  }
  // Verify-then-clear: only delete raw commandLog entries AFTER the archive doc is
  // confirmed saved AND read back with a populated log. Zero-loss by construction.
  function _cmVerifyAndClearLog(ref, endedAt){
    if(!ref||!ref.id){ return; }
    try{
      db().collection('commandHistory').doc(ref.id).get().then(function(doc){
        var ok=doc && doc.exists && doc.data() && Array.isArray(doc.data().log) && doc.data().log.length>0;
        if(!ok){ showToast('⚠️ Log kept (archive not confirmed)'); return; }
        // Delete only entries from BEFORE this op ended, in batches — never touch a new op's fresh entries
        db().collection('commandLog').where('at','<',endedAt).get().then(function(snap){
          if(snap.empty) return;
          var docs=snap.docs, n=docs.length, i=0;
          function batchNext(){
            if(i>=n){ showToast('🧹 Archived '+n+' log entries'); return; }
            var b=db().batch(), end=Math.min(i+400,n);
            for(;i<end;i++) b.delete(docs[i].ref);
            b.commit().then(batchNext).catch(function(){});
          }
          batchNext();
        }).catch(function(){});
      }).catch(function(){});
    }catch(e){}
  }
  // Static-map snapshot of every breadcrumb trail + member position at end-of-op, so the
  // archived report has a visual of everywhere the search covered, centered on the missing
  // person's last-seen location (not HQ), capped to a 50-mile radius.
  function _cmStaticMapURL(){
    try{
      var key=window.MAPS_API_KEY||''; if(!key) return null;
      var sub=(_cmState&&_cmState.subject)||{};
      var c={lat:sub.lastSeenLat,lng:sub.lastSeenLng}; if(c.lat==null||c.lng==null) return null;
      var MAX_MI=50, R=3958.8;
      function distMi(p){ var dLat=(p.lat-c.lat)*Math.PI/180,dLng=(p.lng-c.lng)*Math.PI/180,la=c.lat*Math.PI/180,lb=p.lat*Math.PI/180; var h=Math.sin(dLat/2)*Math.sin(dLat/2)+Math.cos(la)*Math.cos(lb)*Math.sin(dLng/2)*Math.sin(dLng/2); return R*2*Math.atan2(Math.sqrt(h),Math.sqrt(1-h)); }
      var paths=[], pts=[], maxMi=0.5;
      Object.keys(_cmLocs).forEach(function(u){
        var loc=_cmLocs[u]; if(!loc) return;
        var trail=(Array.isArray(loc.trail)?loc.trail:[loc]).filter(function(p){ return distMi(p)<=MAX_MI; });
        trail.forEach(function(p){ maxMi=Math.max(maxMi,distMi(p)); });
        if(trail.length){ pts.push(trail[trail.length-1]); }
        if(trail.length>1){ paths.push('path=weight:4|color:0xdc262699|'+trail.map(function(p){ return p.lat.toFixed(5)+','+p.lng.toFixed(5); }).join('|')); }
      });
      var zoom=Math.max(6,Math.min(15,Math.round(14-Math.log2(Math.max(maxMi,0.5)))));
      var markers=pts.map(function(p){ return 'markers=size:small|color:blue|'+p.lat.toFixed(5)+','+p.lng.toFixed(5); }).join('&');
      var url='https://maps.googleapis.com/maps/api/staticmap?size=640x480&scale=2&maptype=roadmap&center='+c.lat.toFixed(5)+','+c.lng.toFixed(5)+'&zoom='+zoom+'&markers=size:mid|color:orange|label:S|'+c.lat.toFixed(5)+','+c.lng.toFixed(5)+(paths.length?('&'+paths.join('&')):'')+(markers?('&'+markers):'')+'&key='+key;
      return url;
    }catch(e){ return null; }
  }
  function cmEndNight(){
    if(!((myUnit()===cmLeadUnit())||cmAmAdmin())){ showToast('Only the lead or an admin can end it'); return; }
    var report=_cmReportText();
    var still=cmIsMissing()?[]:(STATE.calls||[]).filter(function(c){ return c.status==='open'||c.status==='active'; });
    var body=''
      +(still.length?'<div style="background:#fffbeb;border:1px solid #fde68a;color:#92400e;border-radius:9px;padding:9px 11px;font-size:13px;font-weight:700;margin-bottom:10px;">⚠️ '+still.length+(still.length===1?' call is':' calls are')+' still open ('+still.map(function(c){ return '#'+(c.callNum||'—'); }).join(', ')+'). Ending takes the roster members off '+(still.length===1?'it':'them')+'.</div>':'')
      +'<div style="font-size:12px;color:#6b7280;margin-bottom:10px;">Send the full report if you need it, then end. Ending saves it to Command Logs on its own.</div>'
      +'<pre style="background:#0b1220;color:#cbd5e1;border-radius:10px;padding:12px;font-size:11px;line-height:1.5;white-space:pre-wrap;max-height:30vh;overflow:auto;font-family:\'DM Mono\',monospace;margin-bottom:14px;">'+escapeHTML(report)+'</pre>'
      +'<div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:8px;">'
        +'<button onclick="cmReportWhatsApp()" style="background:#075e54;color:#fff;border:none;border-radius:10px;padding:13px;font-weight:800;font-size:13px;cursor:pointer;">📱 WhatsApp</button>'
        +'<button onclick="cmReportEmail()" style="background:#1e3a5f;color:#fff;border:none;border-radius:10px;padding:13px;font-weight:800;font-size:13px;cursor:pointer;">✉️ Email</button>'
      +'</div>'
      +'<button onclick="cmReportEndConfirm()" style="width:100%;background:#7f1d1d;color:#fff;border:none;border-radius:12px;padding:15px;font-weight:800;font-size:15px;cursor:pointer;margin-top:6px;">🏁 End Operation</button>';
    _cmSheet((cmIsMissing()?'🔍':'🎖️')+' End & Report', body);
  }
  function cmReportWhatsApp(){ var txt=_cmReportText(); try{ window.open('https://wa.me/?text='+encodeURIComponent(txt),'_blank'); }catch(e){ showToast('Could not open WhatsApp'); } _cmAddLog('📱 Report sent via WhatsApp by BC-'+myUnit(),'end'); }
  function cmReportEmail(){ var txt=_cmReportText(); var subj=(cmIsMissing()?'Missing Person Search':'Command Operation')+' Report — '+new Date().toLocaleDateString(); try{ window.location.href='mailto:?subject='+encodeURIComponent(subj)+'&body='+encodeURIComponent(txt); }catch(e){} _cmAddLog('✉️ Report emailed by BC-'+myUnit(),'end'); }
  function cmReportSave(){ _cmSaveHistory(function(){ alert('✅ Saved.\n\nThis end-of-operation report is stored in Command Operation Logs (Settings → Command Center Logs), where you can reopen, WhatsApp, or email it anytime.'); showToast('💾 Saved to Command Logs'); }); }
  function cmReportEndConfirm(){ if(!confirm('End this operation? Members stop sharing their location.')) return; _cmDoEnd(); }
  function _cmDoEnd(){
    _cmAddLog('🏁 Operation ended by BC-'+myUnit(),'end');
    var _endTs=Date.now();
    // Missing Person ops are exactly one linked call — close it so it drops off Open Calls.
    // Command Mode calls are independent dispatch calls and stay open/untouched.
    try{
      var linked=cmIsMissing()?(STATE.calls||[]).find(function(c){ return c.id===((_cmState&&_cmState.linkedCallId)); }):null;
      if(linked&&linked.status!=='done'&&linked.status!=='cancelled'){
        linked.status='done'; linked.completedAt=_endTs; linked.completedBy=myUnit();

        try{ if(typeof logCallEvent==='function') logCallEvent(linked,'completed',{by:myUnit(),responders:(linked.responders||[]).length,durationMin:Math.round((_endTs-linked.createdAt)/60000),viaCommand:true}); }catch(e){}
        _cmSyncCall(linked);
      }
      // Privacy: the name never stays on the call once the search is over (open or already closed)
      if(linked){ linked.caller='Missing person (name withheld)'; linked.notes=_cmScrub(linked.notes||''); delete linked.photo; _cmSyncCall(linked); }
    }catch(e){}
    // Save the permanent archive, then verify-then-clear the raw commandLog (admin/lead only)
    _cmSaveHistory(function(ref){
      if(ref && (cmAmAdmin()||myUnit()===cmLeadUnit())){ setTimeout(function(){ _cmVerifyAndClearLog(ref,_endTs); },600); }
    });
    // Sign EVERYONE out of the operation: release every roster member from any open/active
    // call they were responding to, then clear the roster itself. Their location sharing
    // stops automatically once active:false propagates, and their location docs are wiped below.
    try{
      var _roster={}; cmMembers().forEach(function(m){ _roster[U(m.unit)]=1; });
      (STATE.calls||[]).forEach(function(c){
        if(c.status!=='open'&&c.status!=='active') return;
        if(!(c.responders||[]).some(function(r){ return _roster[U(r.unit)]; })) return;
        (c.responders||[]).forEach(function(r){ if(_roster[U(r.unit)]) _cmAutoRemoved[c.id+'|'+U(r.unit)]=1; });
        c.responders=(c.responders||[]).filter(function(r){ return !_roster[U(r.unit)]; });
        try{ db().collection('calls').doc(String(c.id)).update({ responders:c.responders }); }catch(e){}
      });
      try{ if(typeof save==='function') save(); if(typeof renderCalls==='function') renderCalls(); if(typeof renderHome==='function') renderHome(); }catch(e){}
    }catch(e){}
    if(_cmState) _cmState.members=[];
    db().collection('config').doc('commandMode').set({ active:false, endedAt:_endTs, members:[], subject:firebase.firestore.FieldValue.delete() }, {merge:true}).then(function(){ try{ db().collection('commandLocations').get().then(function(s){ s.forEach(function(d){ d.ref.delete().catch(function(){}); }); }); }catch(e){} var sh=document.getElementById('cmSheet'); if(sh) sh.remove(); closeCommandView(); showToast('🏁 Ended — everyone signed out, saved to Command Logs'); });
  }

  // Command Center Logs — every past incident's notes + log, re-sendable.
  function openCommandLogs(){
    _cmSheet('📚 Command Center Logs','<div id="cmLogsList" style="max-height:66vh;overflow-y:auto;-webkit-overflow-scrolling:touch;"><div style="padding:16px;color:#9ca3af;font-size:13px;">Loading…</div></div>');
    try{
      db().collection('commandHistory').orderBy('endedAt','desc').limit(100).get().then(function(snap){
        var items=[]; snap.forEach(function(d){ var v=d.data()||{}; v._id=d.id; items.push(v); });
        _cmRenderLogsList(items);
      }).catch(function(e){ var el=document.getElementById('cmLogsList'); if(el) el.innerHTML='<div style="padding:16px;color:#dc2626;font-size:13px;">Could not load — '+((e&&e.code)||'error')+'</div>'; });
    }catch(e){ var el=document.getElementById('cmLogsList'); if(el) el.innerHTML='<div style="padding:16px;color:#dc2626;font-size:13px;">Unavailable</div>'; }
  }
  function _cmRenderLogsList(items){
    _cmHist=items||[]; var el=document.getElementById('cmLogsList'); if(!el) return;
    if(!_cmHist.length){ el.innerHTML='<div style="padding:16px;color:#9ca3af;font-size:13px;">No saved incidents yet. They appear here after an operation ends.</div>'; return; }
    el.innerHTML=_cmHist.map(function(v,i){ var when=v.endedAt?new Date(v.endedAt).toLocaleString('en-US',{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'}):''; var dur=(v.startedAt&&v.endedAt)?Math.round((v.endedAt-v.startedAt)/60000):null; var icon=v.type==='missing'?'🔍':'🎖️'; return '<div onclick="cmOpenLog('+i+')" style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:12px 14px;margin-bottom:8px;cursor:pointer;"><div style="display:flex;align-items:center;gap:8px;"><span style="font-size:16px;">'+icon+'</span><span style="font-weight:800;color:#111827;font-size:14px;flex:1;">'+escapeHTML(v.title||(v.type==='missing'?'Missing Person Search':'Command Operation'))+'</span><span style="color:#94a3b8;font-size:18px;">›</span></div><div style="font-size:12px;color:#64748b;margin-top:4px;">'+when+(dur!=null?(' · '+dur+' min'):'')+' · Lead BC-'+U(v.leadUnit||'')+' · '+((v.members||[]).length)+' members · '+((v.log||[]).length)+' log entries</div></div>'; }).join('');
  }
  var _cmArchTab='calls';
  function cmArchTab(i,t){ _cmArchTab=t; cmOpenLog(i); }
  function cmOpenLog(i){
    var v=_cmHist[i]; if(!v) return;
    var defs=[{k:'calls',label:'🚨 Calls'},{k:'chats',label:'💬 Chats'},{k:'log',label:'📝 Notes/Log'}].concat(v.mapImage?[{k:'map',label:'🗺️ Search Map'}]:[]);
    var tabs=defs.map(function(d){ var on=_cmArchTab===d.k; return '<button onclick="cmArchTab('+i+',\''+d.k+'\')" style="flex:1;padding:9px 6px;border:none;border-radius:9px;font-family:inherit;font-size:12px;font-weight:800;cursor:pointer;background:'+(on?'#1e3a5f':'#f1f5f9')+';color:'+(on?'#fff':'#64748b')+';">'+d.label+'</button>'; }).join('');
    var section='';
    if(_cmArchTab==='calls'){
      var calls=v.calls||[];
      section=calls.length? calls.map(function(c){ var st=(c.status==='done')?'COMPLETED':(c.status==='cancelled')?'CANCELLED':(c.status||'open').toUpperCase(); var sc=(c.status==='done')?'#16a34a':(c.status==='cancelled')?'#6b7280':'#d97706'; var dur=(c.completedAt&&c.createdAt)?(' · '+Math.round((c.completedAt-c.createdAt)/60000)+' min'):''; return '<div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:11px 12px;margin-bottom:8px;"><div style="display:flex;align-items:center;gap:8px;"><span style="font-weight:800;color:#0f172a;font-size:14px;">#'+(c.callNum||'—')+' '+escapeHTML(c.typeLabel||c.type||'')+'</span><span style="margin-left:auto;font-size:10px;font-weight:800;color:#fff;background:'+sc+';padding:2px 8px;border-radius:6px;">'+st+'</span></div><div style="font-size:12px;color:#64748b;margin-top:3px;">'+escapeHTML(((c.town||'')+' '+(c.address||'')).trim()||'no location')+dur+'</div><div style="font-size:12px;color:#334155;margin-top:3px;">Responders: '+((c.responders||[]).join(', ')||'none')+'</div>'+(c.notes?'<div style="font-size:12px;color:#78350f;background:#fffbeb;border-radius:7px;padding:6px 8px;margin-top:5px;">📝 '+escapeHTML(c.notes)+'</div>':'')+'</div>'; }).join('') : '<div style="padding:16px;color:#9ca3af;font-size:13px;text-align:center;">No calls recorded for this operation.</div>';
    } else if(_cmArchTab==='chats'){
      var msgs=(v.log||[]).filter(function(e){ return e.channel==='dispatch'||e.channel==='members'; }).slice().sort(function(a,b){ return (a.at||0)-(b.at||0); });
      section=msgs.length? msgs.map(function(e){ var t=new Date(e.at||0).toLocaleTimeString('en-US',{hour:'numeric',minute:'2-digit'}); var tag=e.channel==='dispatch'?'Dispatch':'Members'; var col=e.channel==='dispatch'?'#1e3a5f':'#0e7490'; return '<div style="margin-bottom:8px;"><span style="font-size:9.5px;font-weight:800;color:#fff;background:'+col+';padding:1px 7px;border-radius:5px;">'+tag+'</span> <span style="font-size:13px;color:#0f172a;">'+_cmBoldCalls(escapeHTML(e.text||''))+'</span><div style="font-size:10px;color:#94a3b8;">'+(e.by?'BC-'+U(e.by)+' · ':'')+t+'</div></div>'; }).join('') : '<div style="padding:16px;color:#9ca3af;font-size:13px;text-align:center;">No chat messages in this operation.</div>';
    } else {
      section='<pre style="background:#0b1220;color:#cbd5e1;border-radius:10px;padding:12px;font-size:11px;line-height:1.5;white-space:pre-wrap;font-family:\'DM Mono\',monospace;margin:0;">'+escapeHTML(_cmHistText(v))+'</pre>';
    }
    if(_cmArchTab==='map'){
      section=v.mapImage?('<img src="'+v.mapImage+'" style="width:100%;border-radius:10px;border:1px solid #e2e8f0;display:block;">'):'<div style="padding:16px;color:#9ca3af;font-size:13px;text-align:center;">No map captured for this operation.</div>';
    }
    var body='<div style="display:flex;gap:6px;margin-bottom:12px;">'+tabs+'</div>'
      +'<div style="max-height:44vh;overflow-y:auto;-webkit-overflow-scrolling:touch;margin-bottom:12px;">'+section+'</div>'
      +'<div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;"><button onclick="cmHistWhatsApp('+i+')" style="background:#075e54;color:#fff;border:none;border-radius:10px;padding:12px;font-weight:800;font-size:13px;cursor:pointer;">📱 WhatsApp</button><button onclick="cmHistEmail('+i+')" style="background:#1e3a5f;color:#fff;border:none;border-radius:10px;padding:12px;font-weight:800;font-size:13px;cursor:pointer;">✉️ Email</button></div>'
      +'<button onclick="cmHistDelete('+i+')" style="width:100%;margin-top:8px;background:#fef2f2;color:#b91c1c;border:1px solid #fecaca;border-radius:10px;padding:12px;font-weight:800;font-size:13px;cursor:pointer;">🗑️ Delete this log</button>'
      +'<button onclick="openCommandLogs()" style="width:100%;margin-top:8px;background:transparent;border:none;color:#6b7280;font-size:13px;font-weight:700;padding:6px;cursor:pointer;">‹ Back to all logs</button>';
    _cmSheet('📄 '+escapeHTML(v.title||'Incident'), body);
  }
  function cmCallResp(u){ var m=(STATE.members||[]).find(function(x){ return U(x.unit||x.id)===U(u); }); var ph=m&&m.phone?m.phone:''; if(!ph){ showToast('No phone on file for BC-'+U(u)); return; } try{ window.location.href='tel:'+ph; }catch(e){} }
  function cmRemoveResp(callId,u){ u=U(u); var c=(STATE.calls||[]).find(function(x){ return x.id===callId; }); if(!c) return; var r=(c.responders||[]).find(function(x){ return U(x.unit)===u; }); var nm=r&&r.name?(' '+r.name):''; if(!confirm('Take BC-'+u+nm+' off this call?\n\nThey will be notified not to respond.')) return; if(cmIsActive()) _cmAutoRemoved[callId+'|'+u]=1; try{ if(typeof removeApprovedResponder==='function'){ removeApprovedResponder(callId,u); } else { c.responders=(c.responders||[]).filter(function(x){ return U(x.unit)!==u; }); try{ db().collection('calls').doc(String(callId)).update({ responders:c.responders }); }catch(e){} if(typeof save==='function') save(); } }catch(e){}
    _cmAddLog('➖ BC-'+u+' taken off call '+(c.callNum?('#'+c.callNum):'')+' by BC-'+myUnit(),'assign');
    setTimeout(function(){ if(document.getElementById('cmSheet')) _cmCallPopup(callId); _cmRenderCallRows(); },350); }
  function cmHistDelete(i){ var v=_cmHist[i]; if(!v||!v._id) return; if(!(cmAmAdmin()||myUnit()===U(v.leadUnit||''))){ showToast('Only an admin or the op lead can delete a log'); return; } if(!confirm('⚠️ Delete this log permanently?\n\n“'+((v.title||'Incident'))+'”\n\nThis removes the full report, notes, and activity log from Command Operation Logs for everyone. This cannot be undone.')) return; try{ db().collection('commandHistory').doc(v._id).delete().then(function(){ _cmHist.splice(i,1); showToast('🗑️ Log deleted'); openCommandLogs(); }).catch(function(e){ showToast('Delete failed — '+((e&&e.code)||'error')); }); }catch(e){ showToast('Delete failed'); } }
  function cmHistWhatsApp(i){ var v=_cmHist[i]; if(!v) return; var txt=_cmHistText(v); try{ window.open('https://wa.me/?text='+encodeURIComponent(txt),'_blank'); }catch(e){ showToast('Could not open WhatsApp'); } }
  // Remove a member from the roster entirely — also strips them off any open/active
  // call's responders (undoing the auto-sync) so they drop off the call card too.
  function cmRemoveMember(u){
    u=U(u);
    if(!(cmAmAdmin()||myUnit()===cmLeadUnit())){ showToast('Only an admin or the op lead can remove members'); return; }
    if(u===cmLeadUnit()){ showToast('Lead can\'t be removed — end the op instead'); return; }
    // Custom confirm overlay — native confirm() can freeze/hang in an iOS PWA (esp. inside
    // the cmOverlay full-screen map view, where it was silently swallowed).
    var overlay=document.createElement('div');
    overlay.style.cssText='position:fixed;inset:0;background:rgba(0,0,0,.65);z-index:10500;display:flex;align-items:center;justify-content:center;';
    overlay.innerHTML='<div style="background:#1c1c1e;border:1px solid rgba(255,255,255,.15);border-radius:18px;padding:24px 20px;max-width:300px;width:88%;text-align:center;">'
      +'<div style="font-size:32px;margin-bottom:10px;">✕</div>'
      +'<div style="font-size:16px;font-weight:800;color:#fff;margin-bottom:6px;">Remove BC-'+u+'?</div>'
      +'<div style="font-size:13px;color:rgba(255,255,255,.55);margin-bottom:18px;">They\'ll be taken off any open/active call added through this op.</div>'
      +'<div style="display:flex;gap:10px;">'
      +'<button id="__cmrm_no" style="flex:1;padding:13px;background:rgba(255,255,255,.1);color:#fff;border:none;border-radius:10px;font-size:14px;font-weight:700;cursor:pointer;">Keep</button>'
      +'<button id="__cmrm_yes" style="flex:1;padding:13px;background:var(--red,#dc2626);color:#fff;border:none;border-radius:10px;font-size:14px;font-weight:700;cursor:pointer;">Remove</button>'
      +'</div></div>';
    document.body.appendChild(overlay);
    var close=function(){ if(overlay.parentNode) overlay.parentNode.removeChild(overlay); };
    overlay.addEventListener('click',function(e){ if(e.target===overlay) close(); });
    overlay.querySelector('#__cmrm_no').addEventListener('click',close);
    overlay.querySelector('#__cmrm_yes').addEventListener('click',function(){
      close();
      var members=cmMembers().filter(function(m){ return U(m.unit)!==u; });
      _cmRosterChange([], [u]).then(function(saved){
        if(_cmState) _cmState.members=saved;
        (STATE.calls||[]).forEach(function(c){
          if(c.status!=='open'&&c.status!=='active') return;
          if(!(c.responders||[]).some(function(r){ return U(r.unit)===u; })) return;
          _cmAutoRemoved[c.id+'|'+u]=1;
          c.responders=(c.responders||[]).filter(function(r){ return U(r.unit)!==u; });
          try{ db().collection('calls').doc(String(c.id)).update({ responders:c.responders }); }catch(e){}
        });
        try{ if(typeof save==='function') save(); if(typeof renderCalls==='function') renderCalls(); if(typeof renderHome==='function') renderHome(); }catch(e){}
        if(_cmMarkers[u]){ _cmMarkers[u].setMap(null); delete _cmMarkers[u]; }
        if(_cmTrails[u]){ _cmTrails[u].setMap(null); delete _cmTrails[u]; }
        showToast('BC-'+u+' removed from roster');
        var sh=document.getElementById('cmSheet'); if(sh) sh.remove();
        _cmRefreshView();
      }).catch(function(){ showToast('Failed to remove'); });
    });
  }
  function cmToggleBreadcrumb(u,checked){ _cmBreadcrumbSel[U(u)]=!!checked; _cmRefreshView(); }
  // Called from index.html whenever a dispatcher/member adds someone as a responder
  // on a call (approve, radio, retro, urgent auto-approve) — keeps the missing-person
  // roster in sync so anyone actually on the call is also tracked/sharing location.
  function cmSyncMember(unit,name,phone,callId){
    try{
      if(!cmIsActive()||!cmIsMissing()) return;
      var lk=_cmState&&_cmState.linkedCallId; if(callId&&lk&&callId!==lk) return;   // joined some other call, not the search
      var u=U(unit); if(!u) return;
      if(cmMembers().some(function(m){ return U(m.unit)===u; })) return;
      _cmRosterChange([{unit:u,name:name||''}], []).then(function(saved){
        if(_cmState) _cmState.members=saved;
        showToast('BC-'+u+' added to missing-person roster');
      }).catch(function(){});
    }catch(e){}
  }
  function cmRosterBadgesHTML(call){
    if(!cmIsActive()) return '';
    // Command Mode calls stay normal cards \u2014 only real responders show, no roster strip.
    if(!cmIsMissing()) return '';
    if(!call||call.id!==((_cmState&&_cmState.linkedCallId))) return '';
    var mem=cmMembers(); if(!mem.length) return '';
    var lead=cmLeadUnit();
    var pills=mem.map(function(mm){
      var u=U(mm.unit); var loc=_cmLocs[u]; var stale=!loc||(Date.now()-(loc.at||0))>CM_STALE_MS;
      var isLead=u===lead; var color=isLead?'#3b82f6':(stale?'#9ca3af':'#22c55e'); var label=isLead?'lead':(stale?'no signal':'searching');
      return '<span style="display:inline-flex;align-items:center;gap:5px;background:'+color+';color:#fff;padding:4px 10px;border-radius:8px;font-size:12px;font-weight:800;white-space:nowrap;flex:0 0 auto;">BC-'+u+'<span style="font-weight:600;font-size:9.5px;opacity:.9;">'+label+'</span></span>';
    }).join('');
    return '<div style="display:flex;flex-wrap:nowrap;align-items:center;gap:5px;margin:1px 0 5px;padding:0 13px;overflow-x:auto;-webkit-overflow-scrolling:touch;scrollbar-width:none;"><span style="font-size:10px;font-weight:800;color:rgba(255,255,255,.6);text-transform:uppercase;letter-spacing:.05em;flex:0 0 auto;">'+(cmIsMissing()?'🔍':'🎖️')+' On this call</span>'+pills+'</div>';
  }
  // ── Ask to join a search: goes into the normal approval list, so the lead, dispatch and admins can approve it ──
  function cmJoinBtnHTML(call){
    if(!call||!cmIsLinkedMissingCall(call.id)||call.status==='done'||call.status==='cancelled') return '';
    var u=myUnit(); if(!u||cmIsMember()||u===cmLeadUnit()||(call.responders||[]).some(function(r){ return U(r.unit)===u; })) return '';
    if((call.pendingResponders||[]).some(function(r){ return U(r.unit)===u; })) return '<div class="pending-badge" style="padding:7px 12px;font-size:12px;flex:1 1 calc(50% - 3px);text-align:center;">⏳ Asked to join…</div>';
    return '<button class="call-action" style="background:var(--red);color:#fff;flex:1 1 calc(50% - 3px);font-weight:700;" onclick="event.stopPropagation();cmAskJoin(\''+call.id+'\')">✋ Ask to join</button>';
  }
  function cmAskJoin(callId){
    var c=(STATE.calls||[]).find(function(x){ return x.id===callId; }), u=myUnit(); if(!c||!u) return;
    if(cmIsMember()||(c.responders||[]).some(function(r){ return U(r.unit)===u; })){ showToast('You are already on this search'); return; }
    if((c.pendingResponders||[]).some(function(r){ return U(r.unit)===u; })){ showToast('Already asked. Waiting for approval'); return; }
    _cmSheet('🔍 Join the search?','<div style="font-size:14px;color:#374151;line-height:1.5;margin-bottom:14px;">The search lead will be asked to approve you. Once you are on, your location is shared with command while the app is open. You can leave anytime.</div><button id="cmJoinYes" onclick="cmSendJoin(\''+callId+'\')" style="width:100%;background:#b91c1c;color:#fff;border:none;border-radius:10px;padding:14px;font-weight:800;font-size:15px;cursor:pointer;">✋ Ask to join</button>');
  }
  function cmSendJoin(callId){
    var sh=document.getElementById('cmSheet'); if(sh) sh.remove();
    var c=(STATE.calls||[]).find(function(x){ return x.id===callId; }), u=myUnit(); if(!c||!u) return;
    if(!cmIsLinkedMissingCall(callId)||c.status==='done'||c.status==='cancelled'){ showToast('This search has ended'); return; }
    if((c.pendingResponders||[]).some(function(r){ return U(r.unit)===u; })) return;
    var req={ unit:SESSION.unit, name:SESSION.name||'', phone:SESSION.phone||'', eta:'', notes:'', vehicles:[], isObserver:SESSION.role==='observer', joinSearch:true, time:Date.now(), status:'pending' };
    c.pendingResponders=(c.pendingResponders||[]).concat([req]);
    var draw=function(){ try{ if(typeof renderCalls==='function') renderCalls(); if(typeof renderHome==='function') renderHome(); }catch(e){} };
    // Same one-line add the normal Respond button uses, so two people asking together both stay.
    var send=function(n){ return db().collection('calls').doc(String(callId)).update({ pendingResponders:firebase.firestore.FieldValue.arrayUnion(req), updatedAt:Date.now() }).then(function(){
        try{ if(typeof logCallEvent==='function') logCallEvent(c,'responder_pending',{responder:SESSION.unit}); }catch(e){}
        var units=[]; try{ units=(_staffUnitsForAlert()||[]).map(U); }catch(e){}
        var lead=cmLeadUnit(); if(lead&&units.indexOf(lead)<0) units.push(lead);
        units=units.filter(function(x){ return x&&x!==u; });
        try{ if(units.length) sendPush({ target:'units', units:units, title:'✋ BC-'+u+' wants to join the search · Call #'+(c.callNum||''), body:_nWhat(c), url:'/cobc-dispatch/?page=dispatch', urgent:'true' }); }catch(e){}
        showToast('✋ Asked to join. Waiting for approval');
      }).catch(function(e){ if(n<3) return new Promise(function(r){ setTimeout(r,1500*(n+1)); }).then(function(){ return send(n+1); });
        console.warn('[command] join',e); c.pendingResponders=(c.pendingResponders||[]).filter(function(r){ return r!==req&&r.time!==req.time; }); draw(); showToast('⚠️ Not sent. Check signal and tap again'); }); };
    draw(); return send(0);
  }
  // Guard used by the main dispatch UI: the missing-person linked call can only be closed
  // by ending the operation in Missing Person mode, never via the normal Complete button.
  function cmIsLinkedMissingCall(id){ return !!(cmIsActive()&&cmIsMissing()&&_cmState&&_cmState.linkedCallId===id); }
  function cmHistEmail(i){ var v=_cmHist[i]; if(!v) return; var txt=_cmHistText(v); try{ window.location.href='mailto:?subject='+encodeURIComponent(v.title||'Incident Report')+'&body='+encodeURIComponent(txt); }catch(e){} }

  Object.assign(window, {
    initCommandMode:initCommandMode, openCommandModeAdmin:openCommandModeAdmin, openMissingPersonAdmin:openMissingPersonAdmin,
    openCommandView:openCommandView, closeCommandView:closeCommandView, cmToggleMapExpand:cmToggleMapExpand, cmMemberSignOut:cmMemberSignOut, cmMemberChat:cmMemberChat, cmMemberChatTab:cmMemberChatTab, cmMissingInfo:cmMissingInfo, cmMemberChatPhoto:cmMemberChatPhoto, cmMemberChatSend:cmMemberChatSend,
    cmPhotoView:cmPhotoView, cmSetLinkMode:cmSetLinkMode, cmStartSearchForCall:cmStartSearchForCall, cmFillFromCall:cmFillFromCall, cmSearchBtnHTML:cmSearchBtnHTML, cmOfferSearch:cmOfferSearch, cmPhotoPick:cmPhotoPick, cmPicRemove:cmPicRemove, cmTogglePick:cmTogglePick, cmConfirmStart:cmConfirmStart,
    cmFilterSetup:cmFilterSetup, cmAddMembers:cmAddMembers, cmFilterAdd:cmFilterAdd, cmConfirmAdd:cmConfirmAdd,
    cmFocusMember:cmFocusMember, cmAssignNearest:cmAssignNearest, cmAssignUnitToCall:cmAssignUnitToCall, cmAssignMember:cmAssignMember, cmApproveResp:cmApproveResp, cmRejectResp:cmRejectResp, cmBroadcast:cmBroadcast, cmSendBroadcast:cmSendBroadcast, cmToggleLog:cmToggleLog,
    cmPromptNote:cmPromptNote, cmChatTab:cmChatTab, cmChatSend:cmChatSend, cmOpenChat:cmOpenChat, cmChatMenu:cmChatMenu, cmEditReport:cmEditReport, cmSaveReport:cmSaveReport,
    cmAddNote:cmAddNote, cmEndNight:cmEndNight, cmToggleDraw:cmToggleDraw, cmToggleErase:cmToggleErase, _cmSyncSettingsButton:_cmSyncSettingsButton, _cmSyncCommsButton:_cmSyncCommsButton,
    cmSetCallFilter:cmSetCallFilter, cmCallSearchInput:cmCallSearchInput, _cmCallPopup:_cmCallPopup, cmCallResp:cmCallResp, cmRemoveResp:cmRemoveResp, cmEscalate:cmEscalate, cmClearCall:cmClearCall, cmGeoHelp:cmGeoHelp, cmJoinBtnHTML:cmJoinBtnHTML, cmAskJoin:cmAskJoin, cmSendJoin:cmSendJoin, cmCancelCallCmd:cmCancelCallCmd, cmSaveCloseNote:cmSaveCloseNote, cmSkipCloseNote:cmSkipCloseNote,
    cmManageViewers:cmManageViewers, cmFilterViewers:cmFilterViewers, cmConfirmViewers:cmConfirmViewers, cmRemoveViewer:cmRemoveViewer,
    cmNewCall:cmNewCall,
    cmReportWhatsApp:cmReportWhatsApp, cmReportEmail:cmReportEmail, cmReportSave:cmReportSave, cmReportEndConfirm:cmReportEndConfirm,
    openCommandLogs:openCommandLogs, cmOpenLog:cmOpenLog, cmArchTab:cmArchTab, cmHistWhatsApp:cmHistWhatsApp, cmHistEmail:cmHistEmail, cmHistDelete:cmHistDelete, cmLogExternal:cmLogExternal, cmExternalComplete:cmExternalComplete,
    cmToggleBreadcrumb:cmToggleBreadcrumb, cmRosterBadgesHTML:cmRosterBadgesHTML, cmIsLinkedMissingCall:cmIsLinkedMissingCall, cmIsActive:cmIsActive, cmSyncMember:cmSyncMember, cmRemoveMember:cmRemoveMember, cmNudgeMember:cmNudgeMember, cmToggleWakeLock:cmToggleWakeLock
  });
  if(document.readyState==='loading') document.addEventListener('DOMContentLoaded', function(){ setTimeout(initCommandMode,1200); });
  else setTimeout(initCommandMode,1200);
})();
