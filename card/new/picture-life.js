/* ---------- visitors: now and then something happens in the garden, one thing at a time ---------- */
const between = (a,b) => a + Math.random()*(b-a), oneOf = a => a[Math.floor(Math.random()*a.length)];
let LIFE = null, act = null, nextAct = 6, recent = [], asked = 0;
const M = {};
const lm = (c,o) => M[c] || (M[c] = mat(c,o));
function buildLife(){ LIFE = new T.Group(); HOUSE.add(LIFE); Object.assign(ACTS, MORE_ACTS); }
const ball = (p,c,x,y,z,rx,ry=rx,rz=rx) => { const o = add(p, new T.IcosahedronGeometry(1,2), lm(c), x,y,z); o.scale.set(rx,ry,rz); return o; };
const stick = (p,c,a,b,r) => strut(p,a,b,r,lm(c));
const group = (p,x=0,y=0,z=0) => { const g = new T.Group(); g.position.set(x,y,z); (p||LIFE).add(g); return g; };
const gone = g => { g.traverse(o => o.geometry?.dispose()); g.removeFromParent(); };

/* a walk through a list of [x,z] spots, corners rounded; animals are built facing +x */
function route(spots){ const v = spots.map(([x,z]) => new T.Vector3(x,0,z)).filter((p,i,a) => !i || p.distanceTo(a[i-1])>.05);
 if (v.length<2) v.push(v[0].clone().add(new T.Vector3(.01,0,0)));
 const c = new T.CatmullRomCurve3(v, false, "centripetal"); c.arcLengthDivisions = 400; const len = c.getLength();
 return {len, at(d){ const u = Math.max(0, Math.min(1, d/len)), t = c.getTangentAt(u); return {p:c.getPointAt(u), r:Math.atan2(-t.z, t.x)}; }}; }
const place = (o,r,d,y=0) => { const s = r.at(d); o.position.set(s.p.x, y, s.p.z); o.rotation.y = s.r; };
const turn = (o,to,dt,rate=6) => { const d = ((to-o.rotation.y+Math.PI)%(2*Math.PI)+2*Math.PI)%(2*Math.PI)-Math.PI; o.rotation.y += d*(1-Math.exp(-rate*dt)); };
const ease = (now,to,dt,rate=5) => now + (to-now)*(1-Math.exp(-rate*dt));
const smooth = k => { k = Math.max(0, Math.min(1,k)); return k*k*(3-2*k); };
/* grow in and out at the ends of a walk, so nothing pops into view */
const fade = (o,base,d,len) => o.scale.setScalar(base*Math.max(.001, smooth(Math.min(d, len-d)/1.3)));
const OUT = [-9.6,5.1], IN = [-7.8,4.1];                          // just outside and just inside the gap in the hedge
const lawn = () => [between(-6,-2.8), between(3.8,6.8)];                       // the open grass on the left

/* ---- the models ---- */
function duck(parent, k, body, head){ const g = group(parent); g.scale.setScalar(k);
 ball(g,body,0,.48,0,.46,.3,.32); ball(g,head,.34,.86,0,.22); ball(g,"#ff9a1f",.58,.83,0,.14,.06,.1); add(g, new T.ConeGeometry(.16,.34,7), lm(body), -.5,.58,0).rotation.z = 1.1;
 for (const z of [-.12,.12]) { ball(g,"#141821",.5,.92,z,.035); g.userData["f"+(z>0)] = stick(g,"#ff9a1f",[.02,.26,z],[.06,0,z],.05); } return g; }
function dogModel(){ const g = group(); const fur = "#c8893f", dk = "#6e4a2a"; g.scale.setScalar(1.45);
 const body = group(g); ball(body,fur,0,.72,0,.66,.36,.34); ball(body,"#f3e3c6",.34,.64,0,.34,.3,.3);
 const head = group(body,.66,1.1,0); ball(head,fur,0,0,0,.33,.3,.3); ball(head,"#f3e3c6",.28,-.07,0,.22,.15,.17); ball(head,"#141821",.49,-.04,0,.07);
 for (const z of [-.26,.26]) { ball(head,dk,-.05,.06,z,.13,.27,.08); ball(head,"#141821",.25,.1,z*.55,.045); }
 const tongue = ball(head,"#ff6d86",.36,-.24,0,.1,.04,.08);
 const tail = group(body,-.62,.86,0); stick(tail,fur,[0,0,0],[-.32,.46,0],.09);
 const legs = [[.42,.2],[.42,-.2],[-.4,.2],[-.4,-.2]].map(([x,z]) => { const l = group(body,x,.62,z); stick(l,fur,[0,0,0],[0,-.6,0],.1); ball(l,dk,.05,-.6,0,.13,.08,.11); return l; });
 g.userData = {body, head, tail, legs, tongue}; return g; }
function badgerModel(){ const g = group(); g.scale.setScalar(1.7);
 ball(g,"#6d6f76",0,.45,0,.66,.36,.38); const head = group(g,.7,.5,0); ball(head,"#f4f4f2",0,0,0,.3,.23,.24); ball(head,"#f4f4f2",.25,-.06,0,.18,.13,.14); ball(head,"#141821",.44,-.06,0,.07);
 for (const z of [-.14,.14]) { ball(head,"#22252d",.02,.07,z,.3,.1,.075); ball(head,"#f4f4f2",-.14,.24,z*1.5,.09); ball(head,"#ffffff",.2,.09,z*1.35,.035); }
 ball(g,"#e9e9e6",-.68,.45,0,.18,.12,.12);
 g.userData = {head, legs:[[.36,.2],[.36,-.2],[-.36,.2],[-.36,-.2]].map(([x,z]) => { const l = group(g,x,.32,z); stick(l,"#22252d",[0,0,0],[0,-.3,0],.11); return l; })}; return g; }
function hedgehogModel(){ const g = group(); g.scale.setScalar(2.1); const spikes = group(g);
 ball(spikes,"#6b5138",0,.3,0,.4,.3,.32);
 for (let i=0;i<70;i++){ const a=i*2.39996, u=(i+.5)/70, el = Math.asin(u*.95), n = new T.Vector3(Math.cos(el)*Math.cos(a)*.4, Math.sin(el)*.3, Math.cos(el)*Math.sin(a)*.32);
  if (n.x>.22 && n.y<.2) continue; const c = add(spikes, new T.ConeGeometry(.045,.2,5), lm(i%3?"#8a6b47":"#4d3a28"), n.x, .3+n.y, n.z, false); c.quaternion.setFromUnitVectors(new T.Vector3(0,1,0), n.normalize()); }
 const face = group(g,.36,.2,0); ball(face,"#d9b48a",0,0,0,.17,.13,.14); ball(face,"#141821",.18,-.01,0,.05); for (const z of [-.08,.08]) ball(face,"#141821",.09,.07,z,.028);
 g.userData = {face, spikes}; return g; }
function birdModel(c){ const g = group(); g.scale.setScalar(1.15);
 ball(g,c,0,.22,0,.27,.19,.18); ball(g,c,.22,.4,0,.14); ball(g,"#ffb21f",.38,.39,0,.09,.04,.04); ball(g,"#ff7a5c",.1,.18,0,.2,.14,.19);
 for (const z of [-.1,.1]) ball(g,"#141821",.3,.45,z,.028); add(g, new T.ConeGeometry(.09,.3,6), lm(c), -.36,.28,0).rotation.z = 1.35;
 const wings = [-1,1].map(s => { const w = group(g,0,.28,s*.13); ball(w,c,-.05,0,s*.2,.17,.035,.24); return w; });
 g.userData = {wings}; return g; }
function postmanModel(){ const g = group(); g.scale.setScalar(1.15); const red = "#d8232f", blk = "#1d212b";
 const wheels = [-.62,.62].map(x => { const w = group(g,x,.42,0); add(w, new T.TorusGeometry(.4,.055,8,26), lm(blk), 0,0,0); for (let i=0;i<4;i++) add(w, new T.BoxGeometry(.76,.025,.025), lm("#c6cbd4"), 0,0,0, false).rotation.z = i*.785; return w; });
 [[[-.62,.42,0],[-.2,.98,0]],[[-.2,.98,0],[.42,.96,0]],[[.42,.96,0],[.62,.42,0]],[[-.62,.42,0],[.02,.42,0]],[[.02,.42,0],[-.2,.98,0]],[[.02,.42,0],[.42,.96,0]],[[.42,.96,0],[.4,1.2,0]]].forEach(([a,b]) => stick(g,red,a,b,.045));
 stick(g,blk,[.4,1.2,-.22],[.4,1.2,.22],.035);
 const rider = group(g);
 for (const z of [-.13,.13]) { stick(rider,blk,[-.2,1.1,z],[.12,.86,z],.09); stick(rider,blk,[.12,.86,z],[.02,.46,z],.075); }
 stick(rider,"#e8343f",[-.2,1.12,0],[.06,1.66,0],.2); ball(rider,"#f0c3a0",.14,1.95,0,.18); ball(rider,red,.12,2.06,0,.21,.13,.21); ball(rider,red,.3,2.02,0,.12,.03,.14);
 const arm = group(rider,.02,1.58,.2); stick(arm,"#e8343f",[0,0,0],[.36,-.34,.02],.07);
 stick(rider,"#e8343f",[.02,1.58,-.2],[.38,1.24,-.18],.07);
 soft(rider, .42,.4,.3, lm("#c7a15a"), -.5,.9,0, .06);
 const parcel = soft(LIFE, .5,.36,.42, lm("#b98b55"), 0,0,0, .03); parcel.visible = false;
 g.userData = {wheels, arm, parcel}; return g; }

/* ---- the topiary's night out: where it is depends on the hour; it walks between places, never through the house or car ---- */
const DEN = {home:[8,5,-2.27], hedge:[-3,8.3,Math.PI], window:[-3.3,3.5,Math.PI/2], car:[-.6,7.6,0], inverter:[6.8,2.9,1.9]};
const nightSpot = () => { if (sunAt(world.t).el > -3) return "home"; const h = world.t;
 return h>=22 ? "hedge" : h>=12 ? "home" : h<2 ? "car" : h<3.5 ? "window" : h<5 ? "inverter" : "home"; };
let dino = null;                                                  // {spot, path, gone, clock}
function dinoStep(dt){
 const d = FIXED.dino, want = nightSpot();
 if (!dino) { const [x,z,r] = DEN[want]; d.position.set(x,0,z); d.rotation.y = r; dino = {spot:want, path:null, gone:0, clock:0}; return; }
 if (act && (act.name==="topiary" || ACTS[act.name].dino)) return;       // something else has hold of it
 if (want!==dino.spot && !dino.path) { const [x,z] = DEN[want];     // along the strip in front of the house
   dino.path = route([[d.position.x,d.position.z],[d.position.x,4.2],[x,4.2],[x,z]]); dino.gone = 0; dino.v = 0; dino.spot = want; }
 if (!dt) return;
 if (dino.path) { const left = dino.path.len-dino.gone; dino.v = ease(dino.v, Math.min(2, .35+left), dt, 3); dino.gone += dino.v*dt; dino.clock += dt*dino.v*2.4;
   const s = dino.path.at(dino.gone), step = Math.min(1, dino.v/1.5);
   d.position.set(s.p.x, Math.abs(Math.sin(dino.clock))*.11*step, s.p.z); turn(d, s.r, dt, 4); d.rotation.z = Math.sin(dino.clock)*.045*step;
   if (dino.gone >= dino.path.len) dino.path = null; }
 else { dino.clock += dt; d.position.y = ease(d.position.y, 0, dt); turn(d, DEN[dino.spot][2], dt, 2.5);
   d.rotation.z = ease(d.rotation.z, dino.spot==="home" ? 0 : Math.min(0, Math.sin(dino.clock*.8))*.14, dt, 3); }    // leans in for a look
}
const dinoHome = () => dino && dino.spot==="home" && !dino.path;

/* ---- the acts: each returns a step(t, dt) that says false when it has finished ---- */
const ACTS = {
 birds:{when:e=>e.day && !e.rain && dinoHome(), make(){
   FIXED.dino.updateMatrix();
   const perch = [[.82,2.11,0],[-.3,1.43,.05],[.55,.17,.55]].slice(0, 1+Math.floor(between(0,3))).map(p => new T.Vector3(...p).applyMatrix4(FIXED.dino.matrix));
   const from = new T.Vector3(between(-12,-7), between(9,12), between(2,9)), to = new T.Vector3(between(8,13), between(10,13), between(-6,4));
   const col = oneOf(["#7a5b45","#3f6fb0","#8a8f99"]), birds = perch.map((p,i) => ({g:birdModel(i? oneOf(["#7a5b45","#3f6fb0","#8a8f99"]) : col), p, at:i*.7, stay:between(4,8), hop:between(0,6)}));
   return (t) => { let left = 0;
     birds.forEach(b => { const u = t-b.at, g = b.g, fly = 3; let flap = 0, pos;
      if (u<0) { g.visible = false; left++; return; }
      if (u<fly) { const k = u/fly, e = 1-(1-k)*(1-k); pos = from.clone().lerp(b.p,e); pos.y += Math.sin(k*Math.PI)*1.6; flap = 1; turn(g, Math.atan2(-(b.p.z-from.z), b.p.x-from.x), .2); left++; }
      else if (u<fly+b.stay) { pos = b.p.clone(); const h = Math.sin((u+b.hop)*2.2); if (h>.82) pos.y += (h-.82)*1.4; g.rotation.y += Math.sin(u*.9+b.hop)*.03; left++; }
      else if (u<fly*2+b.stay) { const k = (u-fly-b.stay)/fly; pos = b.p.clone().lerp(to,k*k); pos.y += Math.sin(k*Math.PI)*1.2; flap = 1; turn(g, Math.atan2(-(to.z-b.p.z), to.x-b.p.x), .2); left++; }
      else { g.visible = false; return; }
      g.visible = true; g.position.copy(pos); g.userData.wings.forEach((w,i) => w.rotation.x = flap ? (i?1:-1)*Math.sin(u*22)*.9 : (i?.35:-.35)); });
     if (!left) birds.forEach(b => gone(b.g)); return left>0; }; }},

 dog:{when:e=>!e.rain, make(){
   const d = dogModel(), u = d.userData, size = d.scale.x; let goal = IN, mode = "enter", left = 0, goals = Math.floor(between(4,7)), v = 0, head = 1.1, lean = 0, tuck = 0, shown = 0, stride = 0;
   const bf = group(); const wings = [-1,1].map(s => { const w = group(bf); ball(w, oneOf(["#ffd23e","#ff7aa2","#9be0ff"]), 0,0,s*.14,.13,.015,.14); return w; });
   d.position.set(OUT[0],0,OUT[1]); d.rotation.y = Math.atan2(-(IN[1]-OUT[1]), IN[0]-OUT[0]);
   return (t,dt) => {
     const dx = goal[0]-d.position.x, dz = goal[1]-d.position.z, far = Math.hypot(dx,dz), moving = mode==="enter"||mode==="run"||mode==="home"||mode==="exit";
     v = ease(v, moving ? Math.min(3.6, .8+far*2) : 0, dt, 4);
     if (moving) { const go = Math.min(v*dt, far); if (far>.001) { d.position.x += dx/far*go; d.position.z += dz/far*go; turn(d, Math.atan2(-dz,dx), dt); }
       if (far<.2) { if (mode==="enter") { mode = "run"; goal = lawn(); } else if (mode==="home") { mode = "exit"; goal = OUT; }
         else if (mode==="exit") { gone(d); gone(bf); return false; } else { mode = oneOf(["sit","sniff","spin","sit"]); left = between(1.6,3); } } }
     else { left -= dt; if (mode==="spin") d.rotation.y += dt*5; if (left<=0) { if (--goals>0) { goal = lawn(); mode = "run"; } else { goal = IN; mode = "home"; } } }
     shown = mode==="exit" ? smooth(far/1.6) : Math.min(1, shown+dt*1.5); d.scale.setScalar(size*Math.max(.001,smooth(shown)));
     stride += dt*(4+v*2.6); const step = Math.min(1, (v + (mode==="spin"?2:0))/2.5);
     head = ease(head, mode==="sniff" ? .62 : 1.1, dt); lean = ease(lean, mode==="sit" ? .3 : mode==="sniff" ? -.18 : 0, dt); tuck = ease(tuck, mode==="sit" ? -1.2 : 0, dt);
     u.legs.forEach((l,i) => l.rotation.z = Math.sin(stride + (i%3?Math.PI:0))*.65*step + (i>1 ? tuck : 0));
     u.body.position.y = Math.abs(Math.sin(stride))*.08*step; u.body.rotation.z = lean;
     u.head.position.y = head; u.tail.rotation.x = Math.sin(t*(mode==="sit"?11:7))*.55; u.tongue.visible = mode!=="sniff";
     bf.visible = mode!=="exit" && t>1.5; bf.position.set(d.position.x+Math.cos(t*1.4)*1.3, 1.9+Math.sin(t*2.3)*.4, d.position.z+Math.sin(t*1.8)*1.1); wings.forEach((w,i) => w.rotation.x = (i?1:-1)*Math.abs(Math.sin(t*12)));
     return true; }; }},

 ducks:{when:e=>e.day, make(){
   const r = route([OUT, IN, [-3.5,between(4,4.6)], [-.8,4.4], [0,6], [0,9], [1.9,11]]);
   const mum = duck(null,1.45,"#8a6a48","#1f7a55"), kids = [...Array(3+Math.floor(between(0,3)))].map(() => duck(null,.82,"#ffd84a","#ffd84a"));
   const slow = Math.floor(between(0,kids.length)), stopAt = between(5,9); let d = 0, v = 0;
   return (t,dt) => { v = ease(v, t>stopAt && t<stopAt+2.4 ? 0 : 1.35, dt, 3); d += v*dt;                  // mum stops to count them
     const step = v/1.35;
     place(mum, r, d, Math.abs(Math.sin(t*6))*.05*step); mum.rotation.x = Math.sin(t*6)*.07*step; mum.visible = d<r.len-.02; fade(mum,1.45,d,r.len);
     kids.forEach((k,i) => { let back = 1.35+i*.95; if (i===slow) back += 2.2*Math.sin(Math.PI*smooth((t-3)/7));
       const kd = d-back; k.visible = kd>0 && kd<r.len-.02; place(k, r, kd, Math.abs(Math.sin(t*9+i))*.06); k.rotation.x = Math.sin(t*9+i)*.1; fade(k,.82,kd,r.len); });
     if (d - 1.35 - kids.length*.95 - 3 > r.len) { gone(mum); kids.forEach(gone); return false; } return true; }; }},

 postman:{when:e=>e.day, make(){
   const g = postmanModel(), u = g.userData, inR = route([[2,11.6],[.1,9.2],[0,5],[-.3,3.3],[-.6,2.9]]), outR = route([[-.6,2.9],[-2,3.8],[-.9,5.4],[-.1,9],[2,11.6]]), v = 2.6, arrive = inR.len/v, wait = 2.6, leave = outR.len/v, size = g.scale.x;
   return (t) => { let rolled;
     if (t<arrive) { const k = t/arrive, d = inR.len*(k + k*k - k*k*k); place(g, inR, d); rolled = d; u.arm.rotation.z = 0; g.scale.setScalar(size*Math.max(.001,smooth(d/1.5))); }
     else if (t<arrive+wait) { const k = t-arrive; u.arm.rotation.z = smooth((k-1)/.4)*(1.9+Math.sin(k*8)*.4); rolled = inR.len; turn(g, outR.at(0).r, .016, 5); u.parcel.visible = k>.7; u.parcel.position.set(-.55,0,2.45); }
     else { const k = Math.min(1,(t-arrive-wait)/leave), d = outR.len*(2*k*k - k*k*k); place(g, outR, d); rolled = inR.len+d; u.arm.rotation.z = 0; g.scale.setScalar(size*Math.max(.001,smooth((outR.len-d)/1.5)));
       if (k>=1) { g.visible = false; if (t > arrive+wait+leave+4) { gone(g); gone(u.parcel); return false; } } }
     u.wheels.forEach(w => w.rotation.z = -rolled/.46); return true; }; }},

 badger:{when:e=>!e.day, make(){
   const g = badgerModel(), u = g.userData, size = g.scale.x, r = route([OUT, IN, [-5.6,between(3.6,4.6)], [-3.4,between(4.5,5.5)], [-4.6,between(6.2,6.8)], IN, OUT]);
   const stops = [between(4,6), between(9,12)]; let d = 0, v = 0, pause = 0, n = 0, nose = 0, stride = 0;
   return (t,dt) => { const sniffing = pause>0; if (sniffing) pause -= dt; else if (n<2 && d>stops[n]) { pause = between(1.8,3); n++; }
     v = ease(v, sniffing ? 0 : 1.15, dt, 4); d += v*dt; stride += dt*v*6; nose = ease(nose, sniffing?1:0, dt, 4);
     place(g, r, d, Math.abs(Math.sin(stride))*.04); fade(g,size,d,r.len);
     u.head.position.y = .5 - nose*.24 + nose*Math.sin(t*10)*.03; u.head.rotation.y = nose*Math.sin(t*2.4)*.5;
     u.legs.forEach((l,i) => l.rotation.z = Math.sin(stride + (i%3?Math.PI:0))*.5*Math.min(1,v));
     if (d>=r.len-.01) { gone(g); return false; } return true; }; }},

 hedgehog:{when:e=>!e.day || e.rain, make(){
   const g = hedgehogModel(), u = g.userData, size = g.scale.x, r = route([OUT, IN, [-5.6,between(3.6,4.4)], [-3.4,between(4.6,5.6)], [-4.8,6.6], IN, OUT]), shy = between(4,7);
   let d = 0, v = 0, curled = 0, done = false, stride = 0;
   return (t,dt) => { if (!done && d>shy) { curled = 3; done = true; } if (curled>0) curled -= dt;
     v = ease(v, curled>0 ? 0 : .85, dt, 5); d += v*dt; stride += dt*v*10;
     place(g, r, d, Math.abs(Math.sin(stride))*.025); fade(g,size,d,r.len); u.face.scale.setScalar(Math.max(.001, ease(u.face.scale.x, curled>.6?0:1, dt, 8)));
     if (d>=r.len-.01) { gone(g); return false; } return true; }; }},

 balloon:{when:e=>e.day && !e.rain, make(){
   const g = new T.Group(); SC3.add(g); const c = oneOf([["#e5484d","#ffd23e"],["#3b8ce8","#ffffff"],["#8b5cf6","#2fc98a"]]);
   for (let i=0;i<10;i++) add(g, new T.SphereGeometry(1.05,6,14,i/10*2*Math.PI,2*Math.PI/10), lm(c[i%2]), 0,0,0, false).scale.y = 1.15;
   soft(g, .5,.4,.5, lm("#8a6438"), 0,-2.05,0, .06); for (const x of [-.22,.22]) stick(g,"#3a3f4c",[x,-1.65,0],[x*2.6,-.8,0],.02); g.scale.setScalar(.9);
   const y = between(8.5,10), way = Math.random()<.5?1:-1;
   return (t) => { const fwd = new T.Vector3(); CAM.getWorldDirection(fwd); fwd.y = 0; fwd.normalize(); const x = way*(-13 + t*1.1);
     g.position.set(0, y+Math.sin(t*.7)*.3, 0).addScaledVector(fwd,8).addScaledVector(new T.Vector3(-fwd.z,0,fwd.x), x);
     if (t*1.1>26) { gone(g); return false; } return true; }; }},

 topiary:{when:()=>true, make(){
   const d = FIXED.dino, home = d.rotation.y, size = d.scale.x, leaves = [];
   return (t,dt) => {                                                 // it only moves when you're not quite looking
     if (t<1.2) d.rotation.z = Math.sin(t*22)*.04*t;
     else if (t<3.2) { const k = (t-1.2)/2; d.position.y = Math.abs(Math.sin(k*Math.PI*2))*.9; d.rotation.y = home + Math.sin(k*Math.PI)*1.5; d.rotation.z = 0;
       if (leaves.length<14 && Math.random()<.5) { const l = ball(LIFE,"#5f9455", d.position.x+between(-.6,.6), between(1,2.6), d.position.z+between(-.6,.6), .09,.02,.06); leaves.push(l); } }
     else if (t<4) { d.position.y = 0; d.rotation.y = home; const k = (t-3.2)/.8; d.scale.set(size*(1+.12*Math.sin(k*Math.PI)), size*(1-.14*Math.sin(k*Math.PI)), size); }
     else { d.scale.setScalar(size); d.rotation.y = home; }
     leaves.forEach(l => { if (l.position.y>.04) { l.position.y -= dt*1.1; l.rotation.y += dt*5; l.position.x += Math.sin(t*4+l.position.z)*dt*.4; } });
     if (t>7) { leaves.forEach(gone); return false; } return true; }; }},
};
const conditions = () => ({day: sunAt(world.t).el > -2, dark: sunAt(world.t).el <= -2, rain: world.weather==="Rain", hour: world.t, month: new Date().getMonth()});
function start(name){ if (act) endAct(); const step = ACTS[name].make(); act = {name, step, t:0}; recent = [name, ...recent].slice(0,10); }
function endAct(){ let t = act.t, guard = 0; while (act.step(t += .5, .5) && guard++<400); act = null; }         // run it to the end, so it tidies itself away
/* asked for: every act in turn, newest first, whatever the time or weather (the topiary ones wait until it is at home) */
function surprise(){ const list = [...Object.keys(MORE_ACTS), ...Object.keys(ACTS).filter(k => !MORE_ACTS[k])].filter(k => !(ACTS[k].dino || k==="birds") || dinoHome());
 const name = list[asked++ % list.length]; start(name); return name; }
function life(dt){
 if (!LIFE) return;
 dinoStep(dt);
 if (!dt) return;
 if (act) { act.t += dt; if (!act.step(act.t, dt)) { act = null; nextAct = frameT + between(15,45); } return; }
 if (!env.visitors || frameT < nextAct) return;
 const e = conditions(), list = Object.keys(ACTS).filter(k => ACTS[k].when(e)), fresh = list.filter(k => !recent.includes(k));
 start(oneOf(fresh.length ? fresh : list));
}

mount();
return { el: ROOT, update, surprise, render: () => R3.render(SC3, CAM), frame(dt) { frameT += dt; frame(dt); drawLabels(dt); } };
}
