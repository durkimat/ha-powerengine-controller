/* The picture on the new dashboard's Now page: the house, what it has, the sun and weather as they are, and energy moving
 * along its cables. `peMakePicture(T, env)` is given three.js and a description of the house and its readings:
 *   env.world   {t: hours, weather: "Clear"|"Cloudy"|"Rain", yaw, problem, facing: "home"}, kept up to date by the card
 *   env.facing  the direction the solar panels face, degrees from north        env.sunAt(t) -> {el, az, v: [e, n, up]}
 *   env.read()  {solar, home, grid (+ buying), batt (+ supplying), car, soc}, kW and %, null when unknown
 *   env.hasSolar, env.hasCar, env.visitors (booleans), env.onTap(name)
 * Returns {el, update(), frame(dt), surprise(), render()}. The visitors are in picture-life.js, joined on by the build. */
function peMakePicture(T, env) {
const world = env.world;
const FACING = { get home() { return env.facing; } };
const at = () => ({ ...env.read(), act: "x" }), socAt = () => env.read().soc;
const sunAt = (t) => env.sunAt(t);
const AN = { x: ["", "#2fc98a"] };
const kw = (v) => (v === null || v === undefined ? "?" : Math.abs(v) < 0.005 ? "–" : Math.abs(v) < 0.08 ? `${Math.round(Math.abs(v) * 1000)} W` : `${Math.abs(v).toFixed(1)} kW`);
const hhmm = (h) => `${String(Math.floor(h) % 24).padStart(2, "0")}:${String(Math.floor((h % 1) * 60)).padStart(2, "0")}`;
const mix = (a, b, k) => "#" + [1, 3, 5].map((i) => Math.round(parseInt(a.substr(i, 2), 16) * (1 - k) + parseInt(b.substr(i, 2), 16) * k).toString(16).padStart(2, "0")).join("");
/* ---------- the picture: one matte "scale model" style, lit by the real sun ---------- */
const W = 360, HT = 440;
const col = c => new T.Color(c), lerpC = (a,b,k) => col(a).lerp(col(b), k);
const rad = d => d*Math.PI/180;
let R3, SC3, CAM, HOUSE, BLD, FIXED = {}, dyn, flows = [], built = false, frameT = 0, rainT0 = null, wet = 0, shut = 0, dragged = false;
const BS = .72, BX = -.77, BZ = -.64;                           // the house: its size and where it stands
const ROOT = document.createElement("div");
ROOT.style.cssText = `position:relative;width:100%;aspect-ratio:${W}/${HT};touch-action:pan-y;overflow:hidden;user-select:none`;

const mat = (c, o={}) => new T.MeshStandardMaterial({color:c, roughness:.85, metalness:0, ...o});
const flat = (c, o={}) => new T.MeshBasicMaterial({color:c, ...o});
function add(parent, geo, m, x=0,y=0,z=0, shadow=true){ const o = new T.Mesh(geo, m); o.position.set(x,y,z); o.castShadow = shadow; o.receiveShadow = true; parent.add(o); return o; }
/* a box with softened edges, standing on y */
function soft(parent, w,h,d, m, x,y,z, r=.08){
 const s = new T.Shape(), a=-w/2+r, b=w/2-r;
 s.moveTo(a,0); s.lineTo(b,0); s.quadraticCurveTo(w/2,0,w/2,r); s.lineTo(w/2,h-r); s.quadraticCurveTo(w/2,h,b,h); s.lineTo(a,h); s.quadraticCurveTo(-w/2,h,-w/2,h-r); s.lineTo(-w/2,r); s.quadraticCurveTo(-w/2,0,a,0);
 const g = new T.ExtrudeGeometry(s, {depth:d-2*r, bevelEnabled:true, bevelThickness:r, bevelSize:r*.6, bevelSegments:2, curveSegments:4});
 g.translate(0,0,-(d-2*r)/2); return add(parent, g, m, x,y,z);
}
function strut(parent, a, b, r, m){ const A = new T.Vector3(...a), B = new T.Vector3(...b), d = B.clone().sub(A);
 const o = add(parent, new T.CylinderGeometry(r,r,d.length(),6), m); o.position.copy(A).addScaledVector(d,.5); o.quaternion.setFromUnitVectors(new T.Vector3(0,1,0), d.normalize()); return o; }

function build(){
 R3 = new T.WebGLRenderer({antialias:true, alpha:true}); R3.setPixelRatio(Math.min(2, devicePixelRatio||1)); R3.setSize(W,HT,false);
 R3.shadowMap.enabled = true; R3.shadowMap.type = T.PCFSoftShadowMap;
 R3.domElement.style.cssText = "position:absolute;inset:0;width:100%;height:100%";
 SC3 = new T.Scene(); CAM = new T.PerspectiveCamera(28, W/HT, 1, 200);
 FIXED.hemi = new T.HemisphereLight(0xdcecff, 0x6b6250, 1.6); SC3.add(FIXED.hemi);
 const s = new T.DirectionalLight(0xfff2da, 2.2); s.castShadow = true; s.shadow.mapSize.set(1024,1024); s.shadow.radius = 4; s.shadow.bias = -.0006; s.shadow.normalBias = .04;
 Object.assign(s.shadow.camera, {left:-14,right:14,top:14,bottom:-14,near:1,far:60}); FIXED.sun = s; SC3.add(s);

 /* the ground: a rounded model base */
 FIXED.grass = mat("#86b56a"); const soil = mat("#7a6450");
 add(SC3, new T.CylinderGeometry(11,11,.35,80), FIXED.grass, 0,-.175,0, false);
 add(SC3, new T.CylinderGeometry(11,9.9,1.1,80), soil, 0,-.9,0, false);

 /* the house and everything that turns with it: front (+z) faces the way the panels face */
 HOUSE = new T.Group(); SC3.add(HOUSE);
 const wall = mat("#efe6d8"), brick = mat("#b0644c"), trim = mat("#ffffff"), roof = mat("#4a5262"), stone = mat("#cbc4b8");
 FIXED.panes = []; FIXED.night = 0;                             // each window has its own light (picture-acts.js)
 const WD = 8, DP = 6.2, H1 = 5.3, P40 = rad(40), rise = DP/2*Math.tan(P40);
 BLD = new T.Group(); BLD.scale.setScalar(BS); BLD.position.set(BX,0,BZ); HOUSE.add(BLD);
 soft(BLD, WD+.2, .5, DP+.2, stone, 0,0,0);
 soft(BLD, WD, H1*.5, DP, brick, 0,.2,0);
 soft(BLD, WD, H1*.5, DP, wall, 0,.2+H1*.5,0);
 soft(BLD, WD+.14, .16, DP+.14, trim, 0,H1*.5+.14,0, .04);
 const top = H1+.15;
 /* gables */
 const tri = new T.Shape(); tri.moveTo(-DP/2,0); tri.lineTo(DP/2,0); tri.lineTo(0,rise); tri.closePath();
 const gg = new T.ExtrudeGeometry(tri, {depth:WD-.02, bevelEnabled:false}); gg.translate(0,0,-(WD-.02)/2); gg.rotateY(Math.PI/2); add(BLD, gg, wall, 0,top,0);
 /* roof slopes */
 const run = DP/2+.45, len = run/Math.cos(P40);
 for (const side of [1,-1]){ const g = new T.Group(); g.position.set(0, top+rise+.12, 0); g.rotation.x = side*P40; BLD.add(g);
  add(g, new T.BoxGeometry(WD+.7, .2, len), roof, 0,0, side*len/2);
  for (let k=1;k<7;k++) add(g, new T.BoxGeometry(WD+.72,.03,.05), mat("#3d4554"), 0,.11, side*k*len/7, false);
  add(g, new T.BoxGeometry(WD+.78,.16,.14), trim, 0,-.04, side*len);
  if (side===1) { FIXED.panel = mat("#1f3f78", {roughness:.25, metalness:.35, emissive:"#3d86ff", emissiveIntensity:0});
   for (let r=0;r<2;r++) for (let c=0;c<5;c++){ const x = -2.85+c*1.425, z = .95+r*1.55;
    add(g, new T.BoxGeometry(1.34,.1,1.46), trim, x,.17,z); add(g, new T.BoxGeometry(1.24,.04,1.36), FIXED.panel, x,.23,z, false);
    add(g, new T.BoxGeometry(.03,.02,1.36), mat("#6d8fc4"), x,.26,z, false); } } }
 add(BLD, new T.BoxGeometry(WD+.72,.18,.34), mat("#353d4b"), 0, top+rise+.2, 0);
 /* chimney */
 soft(BLD, .9, 2.2, .7, brick, 2.7, top+rise-1.2, -.9); soft(BLD, 1.05,.2,.85, stone, 2.7, top+rise+1, -.9, .04);
 for (const x of [2.5,2.9]) add(BLD, new T.CylinderGeometry(.13,.16,.4,10), mat("#c5784f"), x, top+rise+1.38, -.9);
 /* windows: frame, glass, bar, sill */
 const win = (x,y,z,ry,w=1.35,h=1.25) => { const g = new T.Group(); g.position.set(x,y,z); g.rotation.y = ry; BLD.add(g);
  add(g, new T.BoxGeometry(w+.18,h+.18,.1), trim, 0,0,.01); const glass = mat("#5d7f9e", {roughness:.25, metalness:.1, emissive:"#ffc56b", emissiveIntensity:0}); FIXED.panes.push({g, m:glass, w, h, lit:1});
  add(g, new T.BoxGeometry(w,h,.06), glass, 0,0,.06, false);
  add(g, new T.BoxGeometry(.07,h,.04), trim, 0,0,.1, false); add(g, new T.BoxGeometry(w+.32,.12,.28), stone, 0,-h/2-.12,.1); };
 for (const [z,ry] of [[DP/2,0],[-DP/2,Math.PI]]) { for (const x of [-2.5,0,2.5]) win(x,4.1,z,ry, x===0?.9:1.4); win(-2.4,1.5,z,ry,1.7); win(2.4,1.5,z,ry,1.7); }
 for (const [x,ry] of [[WD/2,Math.PI/2],[-WD/2,-Math.PI/2]]) for (const z of [-1.35,1.35]) { win(x,4.1,z,ry,1.05); win(x,1.5,z,ry,1.05); }
 /* door and porch */
 soft(BLD, 1.3, 2.3, .14, trim, 0,.2, DP/2+.02, .03); soft(BLD, 1.05, 2.15, .14, mat("#2c6c7e"), 0,.2, DP/2+.07, .03);
 add(BLD, new T.SphereGeometry(.07,8,8), mat("#e8c56a",{metalness:.6}), .32,1.3,DP/2+.17);
 const porch = add(BLD, new T.BoxGeometry(2,.14,.9), roof, 0,2.72,DP/2+.4); porch.rotation.x = .18;
 soft(BLD, 1.8,.16,.9, stone, 0,0,DP/2+.5, .04);
 /* drive, path, garden: everything squared to the house */
 add(HOUSE, new T.BoxGeometry(3.2,.07,9), mat("#bdb6aa"), 1.7,.035,6.3, false);
 add(HOUSE, new T.BoxGeometry(.9,.06,4.6), stone, BX,.03,3.9, false);
 const leaf = [mat("#5f9455",{flatShading:true}), mat("#76a85c",{flatShading:true})], clip = mat("#4f8247"), bark = mat("#7d5d43");
 /* clipped hedge round the edge, open where the drive leaves */
 const gate = Math.atan2(1.7, 10.4), half = .2, GAP = -1.08;
 for (let i=0, N=44; i<N; i++){ const a = gate + half + (i+.5)/N*(2*Math.PI-2*half); if (Math.abs(Math.atan2(Math.sin(a-GAP), Math.cos(a-GAP))) < .1) continue; const seg = soft(HOUSE, 2*Math.PI*10.45/N*.9, .62, .55, clip, Math.sin(a)*10.45, 0, Math.cos(a)*10.45, .2); seg.rotation.y = a; }
 for (const side of [-1,1]) { const a = gate + side*half; soft(HOUSE, .55,1.15,.55, stone, Math.sin(a)*10.45, 0, Math.cos(a)*10.45, .1); }
 const bloom = ["#ff7aa2","#ffd23e","#ffffff","#b98cff","#ff9b52"].map(c=>mat(c));
 const bed = (x0,z0,nx) => { for (let i=0;i<nx;i++) for (let k=0;k<2;k++){ const x=x0+i*.42+(k?.2:0), z=z0+k*.38; strut(HOUSE,[x,0,z],[x,.32,z],.025,leaf[0]); add(HOUSE, new T.IcosahedronGeometry(.13,0), bloom[(i+k*2)%5], x,.38,z); } };
 bed(-5.6,7.6,5); bed(-6.6,2.4,3);
 const tree = (x,z,s) => { add(HOUSE, new T.CylinderGeometry(.16*s,.24*s,1.7*s,7), bark, x,.85*s,z); add(HOUSE, new T.IcosahedronGeometry(1.25*s,1), leaf[0], x,2.4*s,z); add(HOUSE, new T.IcosahedronGeometry(.85*s,1), leaf[1], x+.4*s,3.3*s,z+.2*s); };
 tree(-3.4,-8.2,.95); tree(-8.4,-3.2,.8); tree(-6.6,-6.4,.7);

 /* the topiary: a small tyrannosaurus, on its own two feet */
 const dino = new T.Group(); dino.position.set(8,0,5); dino.rotation.y = -2.27; FIXED.dino = dino;
 const bod = new T.Group(); bod.position.y = -.55; dino.add(bod); dino.scale.setScalar(1.3); HOUSE.add(dino);
 const hedge = mat("#4c8a45",{flatShading:true}), white = mat("#ffffff", {emissive:"#fff3a0", emissiveIntensity:0}), black = mat("#1b1f27"); FIXED.dinoEyes = white; FIXED.dinoSkin = hedge; hedge.emissive.set("#2a7a45");
 const blob = (x,y,z,rx,ry,rz,m=hedge,tilt=0) => { const o = add(bod, new T.IcosahedronGeometry(1,2), m, x,y,z); o.scale.set(rx,ry,rz); o.rotation.z = tilt; return o; };
 for (const z of [-.24,.24]) { blob(.05,.95,z,.2,.42,.18); blob(.22,.68,z,.3,.12,.18); }
 blob(-.05,1.45,0,.72,.48,.42,hedge,.45);
 blob(.45,1.92,0,.3,.5,.28,hedge,-.45); blob(.82,2.35,0,.52,.3,.32); blob(.95,2.07,0,.38,.11,.24,hedge,-.25);
 const tail = add(bod, new T.ConeGeometry(.33,1.55,9), hedge, -1.05,1.22,0); tail.rotation.z = Math.PI/2+.22;
 for (const z of [-.34,.34]) { blob(.58,1.55,z,.26,.08,.08,hedge,-.5); add(bod, new T.SphereGeometry(.09,10,8), white, .95,2.47,z*.78); add(bod, new T.SphereGeometry(.045,8,6), black, 1.02,2.48,z*.94); }
 for (let i=0;i<5;i++) add(bod, new T.ConeGeometry(.05,.13,5), white, .72+i*.13, 2.14, .2, false).rotation.x = Math.PI;

 const carFrom = HOUSE.children.length;
 /* the roadster: red, soft top down, two seats and room for a duck */
 const car = new T.Group(); car.position.set(1.75,.07,7.5); car.rotation.y = Math.PI/2; car.scale.setScalar(1.02); HOUSE.add(car);
 const paint = mat("#d81f2a", {roughness:.28, metalness:.25}), dark = mat("#262a33"), hide = mat("#c9a57b"), chrome = mat("#d5dae2",{metalness:.8, roughness:.25});
 const profile = (draw, depth, m, bevel, z=0) => { const sh = new T.Shape(); draw(sh); const g = new T.ExtrudeGeometry(sh,{depth, bevelEnabled:true, bevelThickness:bevel, bevelSize:bevel, bevelSegments:4, curveSegments:12}); g.translate(0,0,-depth/2); return add(car, g, m, 0,0,z); };
 profile(q => { q.moveTo(-1.95,.42); q.lineTo(1.95,.42); q.quadraticCurveTo(2.2,.46,2.16,.66); q.quadraticCurveTo(2,.92,1.2,1); q.lineTo(.55,1.02); q.lineTo(.45,.62); q.lineTo(-.95,.62); q.lineTo(-1.05,1.04); q.quadraticCurveTo(-1.9,1.1,-2.08,.82); q.quadraticCurveTo(-2.16,.45,-1.95,.42); }, 1.5, paint, .13);
 for (const z of [-.72,.72]) profile(q => { q.moveTo(-1.05,.6); q.lineTo(.55,.6); q.lineTo(.55,1.02); q.quadraticCurveTo(-.25,.9,-1.05,1.04); q.closePath(); }, .12, paint, .05, z);
 add(car, new T.BoxGeometry(1.4,.05,1.34), dark, -.25,.7,0);
 for (const z of [-.36,.36]) { soft(car, .5,.2,.46, hide, -.45,.68,z, .08); const b = soft(car, .2,.66,.46, hide, -.78,.72,z, .08); b.rotation.z = .12; add(car, new T.SphereGeometry(.14,12,10), hide, -.86,1.44,z); }
 add(car, new T.TorusGeometry(.19,.035,8,20), dark, .25,1.05,.36).rotation.set(0,Math.PI/2-.0,0);
 const screen = add(car, new T.BoxGeometry(.05,.56,1.42), mat("#bfe3ff",{transparent:true, opacity:.45, roughness:.1}), .5,1.27,0, false); screen.rotation.z = .5;
 for (const z of [-.72,.72]) strut(car,[.64,1.02,z],[.36,1.53,z],.04,chrome); strut(car,[.36,1.53,-.72],[.36,1.53,.72],.04,chrome);
 const tyre = mat("#1b1f27");
 for (const x of [-1.38,1.38]) for (const z of [-.82,.82]) { add(car, new T.CylinderGeometry(.43,.43,.3,24), tyre, x,.43,z).rotation.x = Math.PI/2; add(car, new T.CylinderGeometry(.24,.24,.33,16), chrome, x,.43,z).rotation.x = Math.PI/2; }
 for (const z of [-.5,.5]) { add(car, new T.SphereGeometry(.15,12,10), flat("#fff6cf"), 2.1,.74,z, false); add(car, new T.BoxGeometry(.08,.14,.34), flat("#8d1016"), -2.19,.82,z, false); }
 /* the soft top folds up from behind the seats */
 const hood = new T.Group(); hood.position.set(-1.05,1.02,0); car.add(hood); FIXED.hood = hood;
 const canvas = mat("#2e2b31",{roughness:1});
 { const sh = new T.Shape(); sh.moveTo(0,0); sh.quadraticCurveTo(.12,.66,.6,.66); sh.lineTo(1.42,.53); sh.lineTo(1.42,.44); sh.lineTo(.62,.56); sh.quadraticCurveTo(.26,.54,.17,0); sh.closePath();
   const g = new T.ExtrudeGeometry(sh,{depth:1.46, bevelEnabled:true, bevelThickness:.04, bevelSize:.03, bevelSegments:2}); g.translate(0,0,-.73); add(hood, g, canvas); }
 FIXED.stowed = soft(car, .42,.2,1.5, canvas, -1.2,1,0, .09);
 FIXED.water = add(car, new T.BoxGeometry(1.42,1,1.3), mat("#49a9e8",{transparent:true, opacity:.72, roughness:.1, metalness:.2}), -.25,.72,0, false);
 const duck = new T.Group(); duck.position.set(-.1,.8,0); car.add(duck); FIXED.duck = duck;
 const yellow = mat("#ffd21f",{roughness:.4});
 add(duck, new T.SphereGeometry(.24,14,12), yellow, 0,0,0).scale.set(1.2,.8,.9); add(duck, new T.SphereGeometry(.15,14,12), yellow, .17,.24,0); add(duck, new T.ConeGeometry(.07,.16,8), mat("#ff8a1f"), .34,.22,0).rotation.z = -Math.PI/2;
 for (const z of [-.09,.09]) add(duck, new T.SphereGeometry(.03,8,6), black, .28,.29,z);

 /* charger post by the drive */
 soft(HOUSE, .42,1.5,.36, mat("#f3f4f6"), 3.75,0,6.4, .1);
 FIXED.ring = flat("#8892a0"); add(HOUSE, new T.TorusGeometry(.12,.035,8,24), FIXED.ring, 3.75,1.12,6.6, false);

 FIXED.carBits = HOUSE.children.slice(carFrom);

 /* battery cabinet and the inverter, out on their own stands, turned towards us */
 const stand = (x,z) => { const g = new T.Group(); g.position.set(x,0,z); g.rotation.y = .87; HOUSE.add(g); soft(g, 2.1,.18,1.25, stone, 0,0,0, .04); return g; };
 const cab = stand(8.15,-4.25);
 soft(cab, 1.75,3.1,.9, mat("#eef1f4",{roughness:.4, metalness:.1}), 0,.18,0, .16);
 add(cab, new T.BoxGeometry(1.2,2.35,.04), mat("#232c3d"), 0,1.65,.46, false);
 FIXED.bars = [...Array(5)].map((_,i) => ({x:0, m:add(cab, new T.BoxGeometry(1,.34,.05), flat("#19d3ac"), 0, .72+i*.44, .5, false)}));
 const inv = stand(5.7,.2);
 soft(inv, 1.6,1.75,.65, mat("#f6f7f9",{roughness:.35, metalness:.15}), 0,.18,0, .14);
 soft(inv, 1.7,.14,.75, mat("#3a4356"), 0,1.93,0, .04);
 add(inv, new T.BoxGeometry(1.05,.5,.03), mat("#1d2536"), 0,1.38,.335, false);
 FIXED.led = flat("#2fc98a"); add(inv, new T.BoxGeometry(.75,.13,.03), FIXED.led, 0,1.38,.36, false);
 for (let i=0;i<5;i++) add(inv, new T.BoxGeometry(1,.035,.03), mat("#c3c9d2"), 0,.45+i*.11,.335, false);

 /* the pylon */
 FIXED.steel = mat("#46536b", {roughness:.5, metalness:.45, emissive:"#7e93c0", emissiveIntensity:0});
 const py = new T.Group(); py.position.set(2.1,0,-8.8); py.rotation.y = .87; py.scale.setScalar(.74); HOUSE.add(py);
 const at4 = (i,y) => { const k = 1.45*(1-y/10.5); return [(i===0||i===3?-1:1)*k, y, (i<2?-1:1)*k]; };
 for (let i=0;i<4;i++){ const j=(i+1)%4; strut(py, at4(i,0), at4(i,8), .15, FIXED.steel);
  [0,2.2,4.3,6.2].forEach((y,m)=>{ const y2 = [2.2,4.3,6.2,8][m]; strut(py, at4(i,y), at4(j,y2), .065, FIXED.steel); strut(py, at4(j,y), at4(i,y2), .065, FIXED.steel); strut(py, at4(i,y2), at4(j,y2), .07, FIXED.steel); }); }
 strut(py,[0,7.9,0],[0,9.4,0],.13,FIXED.steel);
 for (const [y,w] of [[7.2,2.1],[8.5,1.6]]) { strut(py,[0,y,-w],[0,y,w],.13,FIXED.steel); for (const z of [-w,w]) { strut(py,[0,y,z],[0,y-.55,z],.05,FIXED.steel); add(py, new T.CylinderGeometry(.17,.17,.26,10), mat("#8fd3c4"), 0,y-.64,z); } }

 /* the cables, always there; they light up when something flows. Each starts or ends at the inverter */
 const y = .16, V = a => new T.Vector3(...a);
 FIXED.cables = {
  grid: [[2.4,y,-8],[3.9,y,-6.8],[3.9,y,-1.6],[5.2,.45,-.1]],
  batt: [[6.3,.45,-.1],[8.1,y,-.5],[8.1,y,-3.4],[8.15,.45,-3.9]],
  car:  [[5.6,.45,.75],[5,y,1.8],[3.85,y,6],[3.55,.3,6.55],[2.55,.75,7.2]],
  home: [[5,.45,0],[4.4,y,-.9],[3,y,-.9],[2.1,.55,-.9]],
  solar:[[1.75,3.9,1.75],[1.75,3.6,2],[1.75,y,2],[1.95,y,2.5],[4,y,2.5],[5,.45,.7]]};
 soft(HOUSE, .25,.7,.6, mat("#d9dde3"), 2.2,.2,-.9, .05);
 const casing = mat("#232a39",{roughness:.6});
 FIXED.paths = {}; FIXED.casings = {};
 for (const [k,pts] of Object.entries(FIXED.cables)) { const path = new T.CurvePath(); const v = pts.map(V);
  /* straight runs with rounded corners */
  let from = v[0]; for (let i=1;i<v.length;i++){ const b = v[i], inn = b.clone().sub(from), r = Math.min(.45, inn.length()/2);
   if (i===v.length-1) { path.add(new T.LineCurve3(from,b)); break; }
   const out = v[i+1].clone().sub(b), a = b.clone().addScaledVector(inn.normalize(),-r), c = b.clone().addScaledVector(out.clone().normalize(), Math.min(.45,out.length()/2));
   path.add(new T.LineCurve3(from,a)); path.add(new T.QuadraticBezierCurve3(a,b,c)); from = c; }
  FIXED.paths[k] = path; FIXED.casings[k] = add(HOUSE, new T.TubeGeometry(path, 120, .13, 8), casing, 0,0,0, false); }

 FIXED.glowTex = (() => { const c = document.createElement("canvas"); c.width = c.height = 64; const g = c.getContext("2d"), r = g.createRadialGradient(32,32,2,32,32,32);
  r.addColorStop(0,"rgba(255,255,255,1)"); r.addColorStop(.35,"rgba(255,255,255,.45)"); r.addColorStop(1,"rgba(255,255,255,0)"); g.fillStyle = r; g.fillRect(0,0,64,64); return new T.CanvasTexture(c); })();

 /* sun, its path, moon, stars, weather */
 const halo = (inner, outer) => { const c = document.createElement("canvas"); c.width = c.height = 128; const g = c.getContext("2d"), r = g.createRadialGradient(64,64,6,64,64,64);
  r.addColorStop(0,inner); r.addColorStop(1,outer); g.fillStyle = r; g.fillRect(0,0,128,128); return new T.CanvasTexture(c); };
 FIXED.sunBall = new T.Group(); add(FIXED.sunBall, new T.SphereGeometry(.45,24,16), flat("#ffd23e"), 0,0,0, false);
 FIXED.halo = new T.Sprite(new T.SpriteMaterial({map:halo("rgba(255,228,140,.95)","rgba(255,228,140,0)"), depthWrite:false, transparent:true})); FIXED.halo.scale.set(3.2,3.2,1); FIXED.sunBall.add(FIXED.halo); SC3.add(FIXED.sunBall);
 const mc = document.createElement("canvas"); mc.width = mc.height = 128; { const g = mc.getContext("2d"); g.shadowColor = "#fff6d0"; g.shadowBlur = 14; g.fillStyle = "#f6f1da"; g.beginPath(); g.arc(64,64,34,0,7); g.fill(); g.shadowBlur = 0; g.globalCompositeOperation = "destination-out"; g.beginPath(); g.arc(80,52,30,0,7); g.fill(); }
 FIXED.moon = new T.Sprite(new T.SpriteMaterial({map:new T.CanvasTexture(mc), transparent:true, depthWrite:false})); FIXED.moon.scale.set(3,3,1); SC3.add(FIXED.moon);
 FIXED.cloud = mat("#ffffff", {flatShading:false, transparent:true, opacity:.93});
 FIXED.clouds = [...Array(7)].map((_,i) => { const g = new T.Group(); [[0,0,0,1.15],[-1.1,-.25,.1,.8],[1.15,-.2,-.1,.85],[.35,.45,0,.8]].forEach(([x,y,z,r]) => add(g, new T.IcosahedronGeometry(r,2), FIXED.cloud, x,y,z, false)); g.scale.set(1,.7,1);
  g.userData = {u:i*4.3+2, d:6+(i%3)*2, y:13+(i%4)*.8}; SC3.add(g); return g; });
 const drops = []; for (let i=0;i<420;i++){ const a = i*2.39996, r = 11*Math.sqrt((i+.5)/420), y = (i*7.31)%13; drops.push(Math.cos(a)*r,y,Math.sin(a)*r, Math.cos(a)*r-.08,y-.55,Math.sin(a)*r); }
 const rg = new T.BufferGeometry(); rg.setAttribute("position", new T.Float32BufferAttribute(drops,3));
 FIXED.rain = new T.Group(); for (const dy of [0,13]) { const l = new T.LineSegments(rg, new T.LineBasicMaterial({color:"#e3ecff", transparent:true, opacity:.35})); l.position.y = dy; FIXED.rain.add(l); } SC3.add(FIXED.rain);
 dyn = new T.Group(); SC3.add(dyn); buildLife(); built = true;
}

const sunVec = s => new T.Vector3(s.v[0], s.v[2], -s.v[1]);           // east, up, south
/* a little sky dome standing on the roof: true compass direction, true height above the horizon */
const SUN_R = 5.9;
const sunPos = s => sunVec(s).multiplyScalar(SUN_R).add(HOUSE.localToWorld(new T.Vector3(BX,6.3,BZ)));
const hw = (x,y,z) => HOUSE.localToWorld(new T.Vector3(x,y,z));
function project(v){ const p = v.clone().project(CAM); return {x:(p.x+1)/2*W, y:(1-p.y)/2*HT}; }
function clearDyn(){ dyn.traverse(o => { o.geometry?.dispose(); [].concat(o.material||[]).forEach(m=>m.dispose()); }); dyn.clear(); flows = []; }

/* a flow is a train of light pulses: a bright head with a fading tail, running into whatever it feeds */
function pulses(key, path, kwv, colour, thin){
 const len = path.getLength(), k = Math.min(Math.abs(kwv),8), r = thin ? .09 : .17 + k*.012, TAIL = 9;
 const head = new T.SphereGeometry(r,10,8), body = flat(colour), core = flat("#ffffff");
 const n = Math.max(1, Math.round(len/(4.6-k*.28)));
 const items = [...Array(n)].map(() => [...Array(TAIL)].map((_,i) => { const o = new T.Mesh(head, i? body : core); o.scale.setScalar(1-i*.09); dyn.add(o); return o; }));
 const halos = items.map(() => { const sp = new T.Sprite(new T.SpriteMaterial({map:FIXED.glowTex, color:colour, transparent:true, depthWrite:false})); sp.scale.set(r*7,r*7,1); dyn.add(sp); return sp; });
 const arrive = new T.Sprite(new T.SpriteMaterial({map:FIXED.glowTex, color:colour, transparent:true, depthWrite:false, depthTest:false, opacity:0})); arrive.position.copy(path.getPointAt(1)); dyn.add(arrive);
 flows.push({key, path, len, items, halos, arrive, r, v:1.5+Math.min(Math.abs(kwv),13)*.3});
}
function worldPath(k, reverse){
 const pts = FIXED.paths[k].getSpacedPoints(140).map(p => HOUSE.localToWorld(p.clone())); if (reverse) pts.reverse();
 return new T.CatmullRomCurve3(pts, false, "centripetal");
}
function addFlow(k, kwv, colour, reverse){
 if (Math.abs(kwv) < .08 || world.problem) return;
 const path = worldPath(k, reverse);
 add(dyn, new T.TubeGeometry(path, 140, .165, 8), flat(colour, {transparent:true, opacity:.42, depthWrite:false}), 0,0,0, false);
 pulses(k, path, kwv, colour);
}

function update(){
 if (!built) build();
 const n = at(world.t), known = socAt(world.t) !== null, soc = known ? Math.round(socAt(world.t)) : 0, sun = sunAt(world.t), w = world.weather;
 const day = Math.max(0, Math.min(1, (sun.el+6)/12)), dim = w==="Clear"?1:w==="Cloudy"?.6:.38, night = 1-day;
 const A = FACING[world.facing];
 HOUSE.rotation.y = Math.PI - rad(A);
 FIXED.carBits.forEach(o => o.visible = env.hasCar); FIXED.casings.car.visible = env.hasCar; FIXED.casings.solar.visible = env.hasSolar;
 /* we stand north-east, so the sun's path (south) arcs behind and over the house */
 const view = rad(FACING[world.facing] - 50 + world.yaw - 28), tilt = rad(30), dist = 53, target = new T.Vector3(0,3.4,0);
 CAM.position.set(Math.sin(view)*Math.cos(tilt), Math.sin(tilt), -Math.cos(view)*Math.cos(tilt)).multiplyScalar(dist).add(target); CAM.lookAt(target);
 CAM.updateMatrixWorld(); HOUSE.updateMatrixWorld();

 const sv = sunVec(sun), up = sun.el > 0;
 FIXED.sun.position.copy(up ? sv : new T.Vector3(-.4,.7,.5)).multiplyScalar(28);
 FIXED.sun.color.copy(up ? lerpC("#ff9a52","#fff3de", Math.min(1,sun.el/18)) : col("#8ea6e8"));
 FIXED.sun.intensity = up ? .5+2.1*Math.min(1,sun.el/14)*dim : .55;
 FIXED.hemi.intensity = 1.35+.35*day; FIXED.hemi.color.copy(lerpC("#5a6ea8", w==="Clear"?"#dcecff":"#d5dbe4", day));
 FIXED.grass.color.copy(lerpC("#86b56a","#7e9a78", w==="Clear"?0:.7));
 FIXED.night = night; FIXED.panes.forEach(p => p.m.emissiveIntensity = night*.95*p.lit);
 FIXED.dinoEyes.emissiveIntensity = night*.9; FIXED.dinoSkin.emissiveIntensity = night*.22;
 FIXED.panel.emissiveIntensity = Math.min(1,n.solar/4)*.55;
 FIXED.steel.emissiveIntensity = night*.35;
 FIXED.ring.color.set(n.car>.08 ? "#ff5c98" : "#8892a0");
 FIXED.led.color.set(world.problem ? "#e04b4b" : AN[n.act][1]);
 if (w==="Rain") { if (rainT0===null) rainT0 = frameT; } else rainT0 = null;
 FIXED.bars.forEach(({m,x},i) => { const k = Math.max(0,Math.min(1,(soc-i*20)/20)); m.visible = k>0; m.scale.x = Math.max(.001,k); m.position.x = x - .5*(1-k); });

 let top, low; const e = sun.el;
 if (e>10) [top,low] = ["#4f9ae6","#d5eafd"]; else if (e>0) { top = mix("#3a4a80","#4f9ae6",e/10); low = mix("#f2a266","#d5eafd",e/10); }
 else if (e>-8) { top = mix("#3a4a80","#0b1434",-e/8); low = mix("#f2a266","#27365f",-e/8); } else [top,low] = ["#0b1434","#27365f"];
 if (w!=="Clear") { const k = w==="Rain"?.8:.6; top = mix(top, mix("#161d30","#77879e",day), k); low = mix(low, mix("#2a3349","#c3ccd8",day), k); }
 ROOT.style.background = `linear-gradient(${top}, ${low} 62%, ${mix(low,"#ffffff",.15*day)})`;
 ROOT.style.filter = world.problem ? "grayscale(.85)" : "";

 FIXED.sunBall.visible = up; FIXED.sunBall.position.copy(sunPos(sun));
 FIXED.halo.material.opacity = w==="Clear"?1:w==="Cloudy"?.55:.2;
 const toCam = new T.Vector3(); CAM.getWorldDirection(toCam); const right = new T.Vector3().crossVectors(toCam, CAM.up).normalize();
 FIXED.moon.visible = !up; FIXED.moon.position.copy(target).addScaledVector(right, world.t<12?-6.5:6.5); FIXED.moon.position.y = 13.5; FIXED.moon.material.opacity = w==="Clear"?1:.35;
 FIXED.cloud.color.copy(lerpC("#39435e", w==="Rain"?"#9aa6b8":"#ffffff", day));
 const nc = w==="Clear"?1:w==="Cloudy"?5:7; FIXED.clouds.forEach((c,i)=>c.visible = i<nc);
 FIXED.rain.visible = w==="Rain";

 clearDyn();
 /* today's sun path round the house, with a bead on each hour */
 const arc = []; let rise=null, set=null;
 for (let t=0;t<=24;t+=1/12){ const s = sunAt(t); if (s.el>0){ if (rise===null) rise=t; set=t; arc.push(sunPos(s)); } }
 const line = new T.Line(new T.BufferGeometry().setFromPoints(arc), new T.LineDashedMaterial({color:"#fff3c4", dashSize:.35, gapSize:.3, transparent:true, opacity:up?.9:.4})); line.computeLineDistances(); dyn.add(line);
 for (let h=Math.ceil(rise);h<=set;h++) add(dyn, new T.SphereGeometry(h%3?.09:.15,8,8), flat("#fff3c4",{transparent:true, opacity:up?.95:.45}), 0,0,0, false).position.copy(sunPos(sunAt(h)));

 /* energy */
 addFlow("grid", n.grid, n.grid>=0?"#a98bff":"#ff9440", n.grid<0);
 addFlow("batt", n.batt, "#22e6bd", n.batt>0);
 addFlow("car", n.car, "#ff5c98", false);
 addFlow("home", n.home, "#5cb2ff", false);
 addFlow("solar", n.solar, "#ffcc1f", false);
 const roofAt = hw(BX-.6, 5.1, BZ+1.5);
 if (up && n.solar>.08 && !world.problem) { const sp = sunPos(sun); pulses("sunlight", new T.LineCurve3(sp.clone().lerp(roofAt,.12), sp.clone().lerp(roofAt,.9)), n.solar*.5, "#ffe27a", true); }

 /* labels and leader lines over the top */
 const pan = project(hw(BX-1.4, 5.3, BZ+1.6)), wall = project(hw(-2.9,2.2,1.4)), pyl = project(hw(2.1,4.6,-8.8)), car = project(hw(1.75,1.2,8.2)), batt = project(hw(8.15,2.2,-4.25));
 const quiet = v => Math.abs(v)<.08;
 const labels = arrange([
  env.hasSolar && {go:"solar", ax:pan.x, ay:pan.y, val:kw(n.solar), sub:"Solar", c:"#ffd34d"},
  {go:"home", ax:wall.x, ay:wall.y, val:kw(n.home), sub:"Home", c:"#6fb4ff"},
  {go:"grid", ax:pyl.x, ay:pyl.y, val:kw(n.grid), sub:n.grid===null||quiet(n.grid)?"Grid":n.grid>0?"Buying":"Selling", c:n.grid<0?"#ff8a45":"#9b82ff"},
  env.hasCar && {go:"car", ax:car.x, ay:car.y, val:kw(n.car), sub:n.car>.08?"Car charging":"Car", c:"#ff6aa5"},
  {go:"battery", ax:batt.x, ay:batt.y, val:known?soc+"%":"?", sub:n.batt===null||quiet(n.batt)?"Battery":(n.batt<0?"Charging ":"Supplying ")+kw(n.batt), c:"#1fe0b8"}].filter(Boolean));
 const ends = rise===null ? "" : `<text x="180" y="24" text-anchor="middle" style="fill:#fff;font-size:12px;paint-order:stroke;stroke:#0e142466;stroke-width:3px">Sunrise ${hhmm(rise)}  ·  Sunset ${hhmm(set)}</text>`;
 let stars = ""; if (e<0) { let r=3; for (let i=0;i<50;i++){ r=(r*97+31)%359; stars += `<circle cx="${r}" cy="${(r*53+i*29)%180}" r="${i%5?.7:1.3}" fill="#fff" opacity="${w==="Clear"?.8*Math.min(1,-e/6):.15}"/>`; } }
 ROOT.starsEl.innerHTML = stars; ROOT.endsEl.innerHTML = ends;
 for (const k of Object.keys(LBL)) if (!labels.some(o => o.go===k)) delete LBL[k];
 for (const o of labels) { const l = LBL[o.go]; LBL[o.go] = l ? {...l, ...o, x:l.x, y:l.y, tx:o.x, ty:o.y} : {...o, tx:o.x, ty:o.y, a:1}; }
 ROOT.drawn = ""; drawLabels(0);
 frame(0);
}

const phase = {};
function frame(dt){
 for (const f of flows){ const gap = f.r*1.15/f.len, total = 1 + gap*9;
  phase[f.key] = ((phase[f.key]||0) + f.v*dt/f.len/total) % 1;
  let glow = 0;
  f.items.forEach((tail,n) => { const head = (phase[f.key] + n/f.items.length) % 1 * total;       // runs on past the end until the tail is in
   tail.forEach((o,i) => { const u = head - i*gap, on = u>0 && u<1; o.visible = on; if (on) { o.position.copy(f.path.getPointAt(u)); o.position.y += .07; } });
   const h = f.halos[n]; h.visible = head>0 && head<1; if (h.visible) h.position.copy(tail[0].position);
   if (head>.93 && head<1.12) glow = Math.max(glow, 1 - Math.abs(head-1)/.12); });
  f.arrive.material.opacity = Math.max(0,glow)*.85; f.arrive.scale.setScalar(f.r*(6+glow*8)); }
 FIXED.clouds.forEach(c => { const u = c.userData, x = (u.u + frameT*.35)%28 - 14; const fwd = new T.Vector3(); CAM.getWorldDirection(fwd); fwd.y = 0; fwd.normalize();
  c.position.set(0,u.y,0).addScaledVector(fwd,u.d).addScaledVector(new T.Vector3(-fwd.z,0,fwd.x),x); });
 FIXED.rain.position.y = -((frameT*11)%13);
 /* caught in the rain: the car fills, the duck floats, the top closes a bit too late; it drains when the sun is back */
 const since = rainT0===null ? null : frameT-rainT0;
 const wantShut = since!==null && since>4.5 ? 1 : 0, wantWet = since===null ? 0 : since<4.5 ? Math.min(1,since/3.5) : 1;
 shut += Math.max(-dt/1.4, Math.min(dt/1.8, wantShut-shut));
 wet += Math.max(-dt/3, Math.min(dt/3, wantWet-wet));
 const lvl = wet*.3; FIXED.water.visible = wet>.02; FIXED.water.scale.y = Math.max(.001,lvl); FIXED.water.position.y = .72 + lvl/2;
 FIXED.duck.visible = wet>.3 && shut<.5; FIXED.duck.position.y = .72 + lvl + .12 + Math.sin(frameT*3)*.03; FIXED.duck.rotation.y = Math.sin(frameT*.9)*.7;
 FIXED.hood.visible = shut>.02; FIXED.hood.rotation.z = (1-shut)*2.1; FIXED.hood.scale.set(.35+.65*shut,.35+.65*shut,1); FIXED.stowed.visible = shut<.9;
 life(dt);
 R3.render(SC3, CAM);
}
/* Labels float as the view turns, but stay off the drawing: one row in the sky, one under the garden. Every split and order is
   tried, and the one with no crossing lines and the shortest lines wins; keeping last time's choice counts in its favour, so they don't flicker. */
const ROWS = {top:74, bottom:414};
let lastPlan = "", lastRows = null, dragging = false;
const LBL = {};
const pillWidth = o => Math.max(84, o.val.length*9+20, o.sub.length*5.8+16);
const perms = a => a.length<2 ? [a] : a.flatMap((x,i) => perms([...a.slice(0,i), ...a.slice(i+1)]).map(p => [x,...p]));
function spread(row){                                             // each as near above or below its thing as the others allow
 const w = row.map(pillWidth), x = row.map((o,i) => Math.max(w[i]/2+6, Math.min(W-w[i]/2-6, o.ax)));
 for (let i=1;i<row.length;i++) x[i] = Math.max(x[i], x[i-1]+(w[i-1]+w[i])/2+8);
 for (let i=row.length-1;i>=0;i--) x[i] = Math.min(x[i], i===row.length-1 ? W-w[i]/2-6 : x[i+1]-(w[i]+w[i+1])/2-8);
 return x;
}
const side = (a,b,c) => Math.sign((b.x-a.x)*(c.y-a.y)-(b.y-a.y)*(c.x-a.x));
const crosses = (a,b) => side(a.s,a.e,b.s)!==side(a.s,a.e,b.e) && side(b.s,b.e,a.s)!==side(b.s,b.e,a.e);
function arrange(list){
 const lay = (row, y) => { const x = spread(row); return row.map((o,i) => ({...o, x:x[i], y})); };
 if (dragging && lastRows) { const by = Object.fromEntries(list.map(o => [o.go,o]));        // same order, just following
  return [...lay(lastRows[0].map(k=>by[k]), ROWS.top), ...lay(lastRows[1].map(k=>by[k]), ROWS.bottom)]; }
 let best = null;
 for (let mask=0; mask<(1<<list.length); mask++){
  const up = list.filter((_,i) => mask>>i&1), down = list.filter((_,i) => !(mask>>i&1));
  if (up.length<1 || down.length<1 || up.length>3 || down.length>3 || (list.length>3 && (up.length<2 || down.length<2))) continue;
  for (const a of perms(up)) { const ax = spread(a);
   for (const b of perms(down)) { const bx = spread(b);
    const lines = [...a.map((o,i) => ({o, x:ax[i], y:ROWS.top, s:{x:ax[i],y:ROWS.top+18}, e:{x:o.ax,y:o.ay}})), ...b.map((o,i) => ({o, x:bx[i], y:ROWS.bottom, s:{x:bx[i],y:ROWS.bottom-18}, e:{x:o.ax,y:o.ay}}))];
    let score = lines.reduce((t,l) => t + Math.hypot(l.e.x-l.s.x, l.e.y-l.s.y), 0);
    for (let i=0;i<lines.length;i++) for (let j=i+1;j<lines.length;j++) if (crosses(lines[i],lines[j])) score += 5000;
    const plan = a.map(o=>o.go).join()+"/"+b.map(o=>o.go).join();
    if (plan===lastPlan) score -= 120;
    if (!best || score<best.score) best = {score, plan, lines, rows:[a.map(o=>o.go), b.map(o=>o.go)]}; } } }
 lastPlan = best.plan; lastRows = best.rows;
 return best.lines.map(l => ({...l.o, x:l.x, y:l.y}));
}
function pills(list){
 return list.map(o => { const w = Math.max(84, o.val.length*9+20, o.sub.length*5.8+16), x = o.x, y = o.y, up = o.ay < y;
  return `<g class="tap" data-go="${o.go}" opacity="${(o.a??1).toFixed(2)}" style="pointer-events:auto"><path d="M${x} ${up?y-18:y+18}L${o.ax} ${o.ay}" stroke="#fff" stroke-width="1" opacity=".7" style="pointer-events:none"/><circle cx="${o.ax}" cy="${o.ay}" r="2.6" fill="${o.c}" stroke="#fff"/>
   <rect x="${x-w/2}" y="${y-18}" width="${w}" height="36" rx="11" fill="#0e1424" opacity=".8"/><rect x="${x-w/2}" y="${y-8}" width="3" height="16" rx="1.5" fill="${o.c}"/>
   <text x="${x}" y="${y-1}" text-anchor="middle" style="fill:#fff;font-size:14px;font-weight:700">${o.val}</text>
   <text x="${x}" y="${y+12}" text-anchor="middle" style="fill:#c9d2e6;font-size:11.5px">${o.sub}</text></g>`; }).join("");
}

function drawLabels(dt){
 const k = 1-Math.exp(-7*dt), list = Object.values(LBL);
 for (const l of list) {
  if (l.ty!==l.y) { l.a -= dt*6; if (l.a<=0) { l.a = 0; l.x = l.tx; l.y = l.ty; } }
  else { l.a = Math.min(1, l.a+dt*4); l.x += (l.tx-l.x)*k; if (Math.abs(l.tx-l.x)<.3) l.x = l.tx; } }
 const now = list.map(l => `${l.x.toFixed(1)},${l.y},${l.a.toFixed(2)},${l.ax.toFixed(1)},${l.ay.toFixed(1)},${l.val},${l.sub}`).join("|");
 if (now!==ROOT.drawn) { ROOT.drawn = now; ROOT.labelsEl.innerHTML = pills(list); }       // untouched when still, so taps always land
}

function sharpen(){
 const shown = ROOT.clientWidth; if (!shown) return;
 const ratio = Math.max(1, Math.min(3, (devicePixelRatio || 1) * shown / W));
 if (Math.abs(ratio - R3.getPixelRatio()) < .05) return;
 R3.setPixelRatio(ratio); R3.setSize(W,HT,false); R3.render(SC3, CAM);
}

function mount(){
 build();
 const layer = () => { const el = document.createElementNS("http://www.w3.org/2000/svg","svg"); el.setAttribute("viewBox",`0 0 ${W} ${HT}`); el.style.cssText = "position:absolute;inset:0;width:100%;height:100%"; return el; };
 ROOT.starsEl = layer(); ROOT.overEl = layer(); ROOT.overEl.style.pointerEvents = "none";
 ROOT.endsEl = document.createElementNS("http://www.w3.org/2000/svg","g"); ROOT.labelsEl = document.createElementNS("http://www.w3.org/2000/svg","g"); ROOT.overEl.append(ROOT.endsEl, ROOT.labelsEl);
 ROOT.append(ROOT.starsEl, R3.domElement, ROOT.overEl);
 if (typeof ResizeObserver !== "undefined") new ResizeObserver(() => sharpen()).observe(ROOT);
 ROOT.addEventListener("pointerdown", e => { const x0 = e.clientX, y0 = world.yaw; dragged = false;
  const move = m => { const dx = m.clientX-x0; if (Math.abs(dx)>8) dragged = true; if (dragged) { dragging = true; world.yaw = Math.max(-80,Math.min(80,y0 - dx*.45)); update(); } };
  const stop = () => { if (dragging) { dragging = false; update(); } removeEventListener("pointermove",move); removeEventListener("pointerup",stop); removeEventListener("pointercancel",stop); };
  addEventListener("pointermove",move); addEventListener("pointerup",stop); addEventListener("pointercancel",stop); });
 ROOT.addEventListener("click", e => { const go = e.target.closest && e.target.closest("[data-go]"); if (go && !dragged) env.onTap(go.getAttribute("data-go")); });
}
