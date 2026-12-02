import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const html=fs.readFileSync('public/index.html','utf8');
const client=fs.readFileSync('gateway/online-client.js','utf8');
const server=fs.readFileSync('src/clan-online.js','utf8');
const bridge=fs.readFileSync('gateway/ppa-bridge.js','utf8');
// Exercise the exact generated shared mapper with a minimal legacy projection.
const mapStart=html.indexOf('function storageItemForUi(it){');
const mapEnd=html.indexOf('function ppaLegacyStorageItemForUi(it){',mapStart);
assert.ok(mapStart>=0&&mapEnd>mapStart,'shared storage UI mapper is installed');
const mapperCtx={window:{PPA_UI_RESOLVE_IMG:(kind,uid,slot,rarity,cls,pet,ref)=>kind==='material'&&ref==='blood'?'/assets/blood.webp':''},ppaLegacyStorageItemForUi:it=>({name:it.name,uid:it.uid,img:'',count:1})};
vm.createContext(mapperCtx);vm.runInContext(html.slice(mapStart,mapEnd),mapperCtx);
const rawResource={kind:'material',refId:'blood',uid:'blood',name:'Blood',qty:15};
const projected=mapperCtx.storageItemForUi(rawResource);
assert.equal(projected.kind,'material');assert.equal(projected.refId,'blood');assert.equal(projected.count,15);assert.equal(projected.img,'/assets/blood.webp');assert.equal(rawResource.img,undefined);
assert.ok(html.includes('item:(ST.bag||[])[selected.idx]'),'Keeper deposit sends displayed identity');
assert.ok(html.includes('item:((ST.storage||{})[activeStoreMode()]||[])[selected.idx]'),'Keeper withdraw sends displayed identity');
for(const [name,condition] of [
  ['pilot leader toggle',html.includes('clanV2Pilot')&&html.includes('ENABLE_CLAN_PILOT_V2')],
  ['pilot field in both UIs',html.includes('CLAN_LOCAL_STATE.warehouseV2Pilot=!!state.warehouseV2Pilot')&&html.includes('warehouseV2Pilot:!!CLAN_LOCAL_STATE.warehouseV2Pilot')],
  ['Keeper pilot-only buttons',html.includes('if(!ST.warehouseV2Pilot){put.disabled=true;putAll.disabled=true;take.disabled=true;takeAll.disabled=true;}')],
  ['Clan Master pilot-only clicks',html.includes('if(!STATE.warehouseV2Pilot)')],
  ['parent cannot fall through into legacy storageMove',html.includes("if(d.mode==='clan'||d.source==='clanMenu'){ppaClanStorageTransferV2(")],
  ['legacy clan mutation remains blocked',html.includes("function storageMove(mode,direction,idx,source){if(mode==='clan'){try{showPickup(")],
  ['mass clan transfer remains blocked',html.includes("else if(d.type==='storageMoveAll'){if(d.mode==='clan')")],
  ['exclusive fresh-save barrier',client.includes('return PPA.ppaWarehouseTransfer(req);')&&bridge.includes('var saved=await performSave(snap,knownSaveVersion);')],
  ['client sends exact save version',bridge.includes('expectedSaveVersion:saved.version')&&server.includes('b.expectedSaveVersion!==Number(save.row.version)')],
  ['client blocks stale saves after transfer starts',bridge.includes('attempted=true;cloudSaveLoaded=false;')],
  ['pilot scoped by leader',server.includes("m.role!=='leader'||String(c.leader_id)!==id")&&server.includes("pilot&&Number(pilot.enabled)===1")],
  ['pilot schema default off',server.includes("CREATE TABLE IF NOT EXISTS clan_warehouse_pilot_v2")]
])assert.ok(condition,name);

const a=html.indexOf('var PPA_CLAN_V2_BUSY=false;');
const b=html.indexOf('function storageMove(',a);
assert.ok(a>=0&&b>a&&b-a<6000,'Server-only transfer source extracted');
const src=html.slice(a,b);
const potions={uid:'hp_medium',name:'Среднее зелье HP',kind:'consumable',refId:'hp_medium',count:15,rarity:'common',x:'secret-untouched'};
function setup({piloted=true,warehouse=[],bag=[potions],handler=async()=>({ok:true,reload:true})}={}){
  const state={bag:structuredClone(bag),storage:{clan:structuredClone(warehouse),personal:[{name:'personal'}],premium:[{name:'premium'}]}};
  const calls=[],alerts=[],timers=[];
  let reloads=0;
  const ctx={window:{PPA_SERVER_CLAN_STATE:{storage:{items:structuredClone(warehouse)}},PPA_CLAN_STORAGE_HANDLER:async req=>{calls.push(structuredClone(req));return handler(req);}},CLAN_LOCAL_STATE:{warehouseV2Pilot:piloted},INV:state,
    showPickup:(s)=>alerts.push(s),setTimeout:(fn,n)=>timers.push({fn,n}),location:{reload(){reloads++}},console};
  vm.createContext(ctx);vm.runInContext(src,ctx);
  return {ctx,state,calls,alerts,timers,get reloads(){return reloads}};
}
async function settle(){await Promise.resolve();await Promise.resolve();await new Promise(r=>setImmediate(r));}
let t=setup();
const before=structuredClone(t.state);
t.ctx.ppaClanStorageTransferV2('put',0,'keeper');
t.ctx.ppaClanStorageTransferV2('put',0,'clanMenu');
assert.deepEqual(t.state,before,'15 potions stay in bag even while server is responding');
await settle();
assert.equal(t.calls.length,1,'double click blocked');
assert.equal(t.calls[0].item.count,15,'send count 15');
assert.equal(t.calls[0].item.kind,'consumable','send kind');
assert.equal(t.calls[0].item.refId,'hp_medium','send refId');
assert.equal(t.calls[0].bagIndex,0,'correct original bag slot');
assert.match(t.calls[0].requestId,/^w2_[A-Za-z0-9_-]{16,90}$/);
assert.deepEqual(t.state,before,'success cannot locally splice or overwrite items');
assert.equal(t.reloads,1,'authoritative reload after success');
t=setup({warehouse:[potions],bag:[]});
t.ctx.ppaClanStorageTransferV2('take',0,'clanMenu',{uid:'hp_medium',name:'Среднее зелье HP',count:15});
await settle();
assert.equal(t.calls[0].storageIndex,0);
assert.equal(t.calls[0].action,'take');
assert.equal(t.state.bag.length,0,'no speculative withdrawal');
assert.equal(t.state.storage.clan.length,1,'no speculative storage deletion');
assert.equal(t.reloads,1);
t=setup({handler:async()=>{throw Error('D1 outage')}});
t.ctx.ppaClanStorageTransferV2('put',0,'keeper');
await settle();
assert.equal(t.state.bag[0].count,15,'failed move cannot consume 15 potions');
assert.equal(t.state.storage.clan.length,0,'failed move cannot fake item in storage');
assert.equal(t.reloads,0);
assert.equal(t.timers.length,1,'failure reloads old client for fresh cloud state');
t=setup({handler:async()=>{const e=Error('live bag unavailable');e.warehouseNoReload=true;throw e;}});
t.ctx.ppaClanStorageTransferV2('put',0,'keeper');
await settle();
assert.equal(t.timers.length,0,'preflight rejection does not discard unsaved local bag by reloading');
assert.equal(t.state.bag[0].count,15);
t=setup({piloted:false});
t.ctx.ppaClanStorageTransferV2('put',0,'keeper');
await settle();
assert.equal(t.calls.length,0,'pilot disabled sends no server request');
assert.equal(t.state.bag[0].count,15);
console.log('PASS V2 client end-to-end: Keeper + Clan Master, 15 potions, metadata, double tap, authoritative reload, failed request, pilot off.');

/* Execute the actual gateway bridge with fake HTTP; no Telegram/D1 access. */
{
  const req={action:'put',requestId:'w2_test_nonce_123456789',bagIndex:0,item:{name:'Potion',count:15}};
  function harness(lexical=false){
    const calls=[];let version=12,gate=null,failMove=false,failSave=false,refuseMove=false;
    const cloud={ready:true,version:12,timer:0};
    let snap={bag:[{name:'Potion',count:15}]};
    const win={Telegram:{WebApp:{initData:'mock',ready(){},expand(){}}},PPA_CLOUD:cloud,ppaBuildSaveObject:()=>snap};
    const ls={getItem(){return null},removeItem(){},setItem(){}};
    const reply=data=>({ok:true,json:async()=>data});
    const fetch=async(path,opts)=>{
      const body=JSON.parse(opts.body);calls.push({path,body});
      if(path==='/api/auth')return reply({ok:true,user:{id:'777'}});
      if(path==='/api/save/load')return reply({ok:true,version,state:{bag:[]}});
      if(path==='/api/save'){
        if(gate){const pending=gate;gate=null;await pending;}
        if(failSave)throw Error('save network down');
        assert.equal(body.version,version);
        return reply({ok:true,version:++version});
      }
      if(path==='/api/clan/action'){
        assert.equal(body.expectedSaveVersion,version);
        if(failMove)throw Error('lost response');
        if(refuseMove)return {ok:false,status:423,json:async()=>({ok:false,code:'CLAN_STORAGE_READONLY',message:'Read only'})};
        return reply({ok:true,saveVersion:++version});
      }
      throw Error('unexpected '+path);
    };
    const ctx={window:win,fetch,localStorage:ls,sessionStorage:ls,
      setTimeout(f){f();return 1},clearTimeout(){},showPickup(){},console};
    if(lexical){ctx.runtimeCloud=cloud;ctx.liveSnapshot=()=>snap;delete win.PPA_CLOUD;delete win.ppaBuildSaveObject;}
    vm.runInNewContext((lexical?'const PPA_CLOUD=runtimeCloud;const ppaBuildSaveObject=liveSnapshot;\n':'')+bridge,ctx);
    return {win,cloud,calls,setGate(p){gate=p},setSnap(s){snap=s},
      setFailMove(){failMove=true},setFailSave(){failSave=true},setRefuseMove(){refuseMove=true}};
  }
  async function spin(pred){for(let i=0;i<100;i++){if(pred())return;await Promise.resolve()}throw Error('pending save not reached')}
  let h=harness();
  await h.win.PPA.ppaLoadSave();
  let release;h.setGate(new Promise(r=>release=r));
  const older=h.win.PPA.ppaSaveGame({bag:[{name:'old',count:1}]},12);
  await spin(()=>h.calls.some(c=>c.path==='/api/save'));
  const moving=h.win.PPA.ppaWarehouseTransfer(req);
  assert.equal(h.cloud.ready,false);
  await assert.rejects(h.win.PPA.ppaSaveGame({bag:[]},12),{code:'CLAN_WAREHOUSE_BUSY'});
  await assert.rejects(h.win.PPA.ppaWarehouseTransfer(req));
  await assert.rejects(h.win.PPA.ppaLoadSave(),{code:'CLAN_WAREHOUSE_BUSY'});
  release();await older;await moving;
  const writes=h.calls.filter(c=>c.path==='/api/save'||c.path==='/api/clan/action');
  assert.equal(writes.length,3);
  assert.equal(writes[1].body.state.bag[0].count,15);
  assert.equal(writes[2].body.expectedSaveVersion,14);
  await assert.rejects(h.win.PPA.ppaSaveGame({bag:[]},14),{code:'CLOUD_SAVE_NOT_LOADED'});
  assert.equal(h.cloud.ready,false);
  h=harness();await h.win.PPA.ppaLoadSave();h.setSnap(null);
  await assert.rejects(h.win.PPA.ppaWarehouseTransfer(req),e=>e.warehouseNoReload===true);
  assert.equal(h.cloud.ready,true);
  assert.equal(h.calls.some(c=>c.path==='/api/clan/action'),false);
  h=harness();await h.win.PPA.ppaLoadSave();h.setFailMove();
  await assert.rejects(h.win.PPA.ppaWarehouseTransfer(req),/lost response/);
  assert.equal(h.cloud.ready,false);
  await assert.rejects(h.win.PPA.ppaSaveGame({bag:[]},13),{code:'CLOUD_SAVE_NOT_LOADED'});
  h=harness();await h.win.PPA.ppaLoadSave();h.setFailSave();
  await assert.rejects(h.win.PPA.ppaWarehouseTransfer(req),e=>e.warehouseNoReload===true);
  assert.equal(h.cloud.ready,true);
  assert.equal(h.calls.some(c=>c.path==='/api/clan/action'),false);
  h=harness();await h.win.PPA.ppaLoadSave();h.setRefuseMove();
  await assert.rejects(h.win.PPA.ppaWarehouseTransfer(req),e=>e.warehouseNoReload===true&&e.code==='CLAN_STORAGE_READONLY');
  assert.equal(h.cloud.ready,true,'confirmed refusal with unchanged save does not reload');
  h=harness(true);await h.win.PPA.ppaLoadSave();
  assert.equal(h.win.PPA_CLOUD,undefined,'real game uses a top-level lexical const, not window');
  await h.win.PPA.ppaWarehouseTransfer(req);
  assert.equal(h.cloud.ready,false);
  assert.ok(h.calls.some(c=>c.path==='/api/clan/action'),'lexical cloud state allows actual transfer');
  h=harness(true);await h.win.PPA.ppaLoadSave();h.setRefuseMove();
  await assert.rejects(h.win.PPA.ppaWarehouseTransfer(req),e=>e.warehouseNoReload===true);
  assert.equal(h.cloud.ready,true,'lexical cloud readiness restored after known rejection');
  assert.match(html.slice(0,1024),/<meta charset="utf-8">/i,'UTF-8 declared in first 1024 bytes');
  console.log('PASS warehouse bridge: exclusive queue, live bag, exact version, lexical cloud state, no stale write, network and preflight failures.');
}
