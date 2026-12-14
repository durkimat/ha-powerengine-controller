/* ---------- more visitors: indoors, on the roof and round the garden. Part of the picture, joined on by the build between picture.js and
 * picture-life.js, whose helpers these use (only when an act runs, so the order of the files does not matter to them). Each act is
 * {when(conditions), make() -> step(t, dt)}; step says false when it has finished, and by then has put back whatever it borrowed. ---------- */
const FM = {}, TEX = {};
const fm = (c, o) => FM[c] || (FM[c] = flat(c, o));
const V3 = (x, y, z) => new T.Vector3(x, y, z);
const bx = (p, m, w, h, d, x, y, z) => add(p, new T.BoxGeometry(w, h, d), m, x, y, z, false);
const heading = (dx, dz) => Math.atan2(-dz, dx);                                // models face +x
const shuffle = (a) => a.map((v) => [Math.random(), v]).sort((p, q) => p[0] - q[0]).map((p) => p[1]);
/* which part of a script we are in: [number, seconds into it, 0..1 through it] */
const part = (t, lengths) => { for (let i = 0; i < lengths.length; i++) { if (t < lengths[i]) return [i, t, t / lengths[i]]; t -= lengths[i]; } return [lengths.length, t, 1]; };

/* a word or a symbol that floats in the air */
function emote(text, colour = "#ffffff", size = 1) {
 const key = text + colour;
 if (!TEX[key]) { const c = document.createElement("canvas"); c.width = 320; c.height = 80; const g = c.getContext("2d");
  g.font = "bold 52px sans-serif"; g.textAlign = "center"; g.textBaseline = "middle"; g.lineWidth = 9; g.lineJoin = "round"; g.strokeStyle = "#141c30";
  g.strokeText(text, 160, 42); g.fillStyle = colour; g.fillText(text, 160, 42); TEX[key] = new T.CanvasTexture(c); }
 const s = new T.Sprite(new T.SpriteMaterial({ map: TEX[key], transparent: true, depthWrite: false, depthTest: false }));
 s.scale.set(size * 4.2, size * 1.05, 1); LIFE.add(s); return s;
}
const drop = (s) => { s.material.dispose(); s.removeFromParent(); };
/* little things that rise, drift and vanish: notes, sparkles, hearts, steam */
function puffs() {
 const list = [];
 return {
  add(o, at, rise = .9, life = 1.6) { o.position.copy(at); list.push({ o, t: 0, rise, life, sway: between(0, 6), s: o.scale.clone() }); },
  step(dt) { for (let i = list.length - 1; i >= 0; i--) { const p = list[i]; p.t += dt; p.o.position.y += p.rise * dt; p.o.position.x += Math.sin(p.t * 4 + p.sway) * dt * .4;
     p.o.scale.copy(p.s).multiplyScalar(Math.max(.001, smooth(Math.min(p.t / .25, (p.life - p.t) / .5))));
     if (p.t >= p.life) { if (p.o.isSprite) drop(p.o); else gone(p.o); list.splice(i, 1); } } },
  clear() { list.forEach((p) => (p.o.isSprite ? drop(p.o) : gone(p.o))); list.length = 0; },
 };
}
const spark = (at, colour, r = .08) => ball(LIFE, colour, at.x, at.y, at.z, r);

/* ---- windows ---- */
const faceOf = (p) => ({ pos: p.g.getWorldPosition(new T.Vector3()), n: V3(0, 0, 1).applyQuaternion(p.g.getWorldQuaternion(new T.Quaternion())) });
/* the windows we can see just now, the squarest-on first */
function seenPanes() {
 HOUSE.updateMatrixWorld(true);
 const scored = FIXED.panes.map((p) => { const f = faceOf(p); return { p, s: f.n.dot(CAM.position.clone().sub(f.pos).normalize()) }; }).sort((a, b) => b.s - a.s);
 const good = scored.filter((x) => x.s > .35); return (good.length ? good : scored.slice(0, 2)).map((x) => x.p);
}
const upstairs = (list) => list.filter((p) => p.g.position.y > 3).concat(list)[0];
const paneAt = (p, x = 0, y = 0, out = .2) => { p.g.updateMatrixWorld(true); return LIFE.worldToLocal(p.g.localToWorld(V3(x, y, out))); };
function light(p, lit, colour) { p.lit = lit; p.m.emissive.set(colour || "#ffc56b"); p.m.emissiveIntensity = FIXED.night * .95 * lit; }
const lightsBack = () => FIXED.panes.forEach((p) => light(p, 1));
/* someone seen through a window: head, shoulders and an arm that can wave */
function figure(pane, shirt) {
 const dark = FIXED.night > .5, g = group(pane.g, 0, 0, .13);
 const skin = fm(dark ? "#3a2b30" : "#f0c3a0"), top = fm(dark ? "#2a2433" : shirt || oneOf(["#e8343f", "#2f9e8f", "#7a5bd6", "#e0962a"]));
 const head = add(g, new T.CircleGeometry(.2, 16), skin, 0, .08, 0, false);
 add(head, new T.CircleGeometry(.21, 16, 0, Math.PI), fm(dark ? "#1c1620" : "#4a3426"), 0, .04, .005, false);
 bx(g, top, .48, pane.h / 2 - .08, .01, 0, -pane.h / 4 - .06, 0);
 const arm = group(g, .24, -.18, .01); bx(arm, top, .11, .42, .01, 0, .17, 0); add(arm, new T.CircleGeometry(.08, 10), skin, 0, .42, .006, false); arm.visible = false;
 g.userData = { head, arm }; return g;
}

/* ---- people and animals out of doors ---- */
function person(shirt, legs = "#33415e", k = .95) {
 const g = group(); g.scale.setScalar(k);
 const limb = (x, y, z, len, c, r) => { const l = group(g, x, y, z); stick(l, c, [0, 0, 0], [0, -len, 0], r); return l; };
 const l = [-.13, .13].map((z) => limb(0, .82, z, .82, legs, .1));
 stick(g, shirt, [0, .84, 0], [0, 1.45, 0], .23); ball(g, "#f0c3a0", 0, 1.8, 0, .21); ball(g, "#4a3426", -.03, 1.92, 0, .22, .13, .22);
 for (const z of [-.08, .08]) ball(g, "#141821", .2, 1.83, z, .03);
 const arms = [-.29, .29].map((z) => limb(0, 1.4, z, .55, shirt, .075));
 g.userData = { legs: l, arms, k }; return g;
}
const stepOut = (p, phase, amp = 1) => { const u = p.userData; u.legs.forEach((l, i) => l.rotation.z = Math.sin(phase + i * Math.PI) * .6 * amp); u.arms.forEach((a, i) => a.rotation.z = -Math.sin(phase + i * Math.PI) * .45 * amp); };
/* walk something d along a route; it swings its legs as it goes */
const tread = (p, r, d, y = 0) => { place(p, r, Math.max(0, Math.min(r.len, d)), y); stepOut(p, d * 4.2, d > 0 && d < r.len ? 1 : 0); };
/* a four-legged animal facing +x */
function beast(fur, chest, k, { ears = .2, tail = .5, bushy = .09 } = {}) {
 const g = group(); g.scale.setScalar(k);
 ball(g, fur, 0, .5, 0, .46, .25, .23); ball(g, chest, .25, .44, 0, .23, .2, .2);
 const head = group(g, .5, .76, 0); ball(head, fur, 0, 0, 0, .22); ball(head, chest, .15, -.06, 0, .13, .1, .12); ball(head, "#141821", .28, -.04, 0, .045);
 for (const z of [-.12, .12]) { add(head, new T.ConeGeometry(.08, ears, 6), lm(fur), -.02, .2, z); ball(head, "#141821", .17, .06, z * .7, .035); }
 const tl = group(g, -.42, .58, 0); stick(tl, fur, [0, 0, 0], [-tail * .6, tail * .65, 0], bushy); ball(tl, chest, -tail * .6, tail * .65, 0, bushy * 1.2);
 const legs = [[.28, .13], [.28, -.13], [-.28, .13], [-.28, -.13]].map(([x, z]) => { const l = group(g, x, .4, z); stick(l, fur, [0, 0, 0], [0, -.38, 0], .065); return l; });
 g.userData = { head, tail: tl, legs, k }; return g;
}
const trot = (b, phase, amp = 1) => b.userData.legs.forEach((l, i) => l.rotation.z = Math.sin(phase + (i % 3 ? Math.PI : 0)) * .6 * amp);
function owlModel() {
 const g = group(); g.scale.setScalar(1.5); ball(g, "#8a6a48", 0, .34, 0, .27, .34, .26); ball(g, "#d9c3a0", .12, .28, 0, .18, .24, .19);
 const head = group(g, 0, .74, 0); ball(head, "#8a6a48", 0, 0, 0, .25, .22, .25);
 for (const z of [-.1, .1]) { ball(head, "#ffe27a", .2, .02, z, .09); ball(head, "#141821", .28, .02, z, .045); add(head, new T.ConeGeometry(.06, .18, 5), lm("#8a6a48"), 0, .22, z * 1.5); }
 ball(head, "#ff9a1f", .25, -.08, 0, .06);
 const wings = [-1, 1].map((s) => { const w = group(g, 0, .48, s * .24); ball(w, "#6e5236", -.05, -.12, s * .08, .18, .24, .05); return w; });
 g.userData = { head, wings }; return g;
}
function frogModel() {
 const g = group(); g.scale.setScalar(1.6); ball(g, "#4fae4a", 0, .2, 0, .28, .18, .23); ball(g, "#4fae4a", .2, .3, 0, .18, .13, .18);
 for (const z of [-.12, .12]) { ball(g, "#ffffff", .26, .44, z, .09); ball(g, "#141821", .33, .45, z, .045); ball(g, "#3c8c39", -.15, .09, z * 1.8, .2, .08, .08); }
 const throat = ball(g, "#d8f0a0", .3, .2, 0, .1); g.userData = { throat }; return g;
}
function snailModel() {
 const g = group(); g.scale.setScalar(3); ball(g, "#b9c27a", .05, .1, 0, .36, .09, .13); ball(g, "#c4683c", -.1, .34, 0, .25, .25, .17); ball(g, "#e0915c", -.1, .34, 0, .14, .14, .19);
 const eyes = [-.07, .07].map((z) => { const e = group(g, .34, .15, z); stick(e, "#b9c27a", [0, 0, 0], [.08, .24, 0], .025); ball(e, "#141821", .09, .26, 0, .045); return e; });
 g.userData = { eyes }; return g;
}
/* the little one's kite, its string redrawn as it flies */
function kiteModel() {
 const g = group(); const tri = (pts, c) => { const s = new T.Shape(); s.moveTo(...pts[0]); pts.slice(1).forEach((p) => s.lineTo(...p)); add(g, new T.ShapeGeometry(s), fm(c, { side: T.DoubleSide }), 0, 0, 0, false); };
 tri([[0, .8], [.5, .2], [0, .2]], "#ff5c98"); tri([[0, .8], [-.5, .2], [0, .2]], "#ffd23e"); tri([[-.5, .2], [0, -.6], [0, .2]], "#3b8ce8"); tri([[.5, .2], [0, -.6], [0, .2]], "#2fc98a");
 const bows = [1, 2, 3].map(() => ball(LIFE, "#ff9440", 0, 0, 0, .12, .07, .07));
 const geo = new T.BufferGeometry().setFromPoints([V3(0, 0, 0), V3(0, 1, 0)]); const string = new T.Line(geo, new T.LineBasicMaterial({ color: "#f4f4f4" })); string.frustumCulled = false; LIFE.add(string);
 g.userData = { bows, string }; return g;
}
function scooter() {
 const g = group(); g.scale.setScalar(1.15); const red = "#2f9e44";
 const wheels = [-.55, .6].map((x) => { const w = group(g, x, .26, 0); add(w, new T.TorusGeometry(.2, .08, 8, 18), lm("#1d212b"), 0, 0, 0); bx(w, lm("#c6cbd4"), .34, .04, .04, 0, 0, 0); return w; });
 ball(g, red, -.45, .55, 0, .36, .24, .22); bx(g, lm(red), .75, .1, .3, .05, .34, 0); stick(g, red, [.45, .34, 0], [.62, 1.15, 0], .07); stick(g, "#1d212b", [.62, 1.15, -.22], [.62, 1.15, .22], .035);
 stick(g, "#33415e", [-.3, .75, 0], [.15, .75, 0], .11); stick(g, "#33415e", [.15, .75, 0], [.3, .38, 0], .09); stick(g, "#e8343f", [-.3, .75, 0], [-.1, 1.35, 0], .2);
 ball(g, "#f0c3a0", -.06, 1.62, 0, .18); ball(g, "#e8343f", -.08, 1.7, 0, .23, .18, .23); stick(g, "#e8343f", [-.05, 1.25, .2], [.55, 1.14, .2], .065);
 const box = soft(g, .5, .34, .5, lm("#e8343f"), -.82, .78, 0, .04);
 g.userData = { wheels, box }; return g;
}
function saucer() {
 const g = new T.Group(); LIFE.add(g); const hull = ball(g, "#c6cbd4", 0, 0, 0, 1.5, .34, 1.5); hull.castShadow = false; ball(g, "#7fe3ff", 0, .26, 0, .62, .46, .62); ball(g, "#5fd06a", 0, .42, 0, .2);
 const lamps = [...Array(8)].map((_, i) => { const a = i / 8 * 6.283; return add(g, new T.SphereGeometry(.12, 8, 6), flat("#ffd23e"), Math.cos(a) * 1.32, -.1, Math.sin(a) * 1.32, false); });
 const beam = add(g, new T.ConeGeometry(1.6, 5.4, 20, 1, true), flat("#a8ffd0", { transparent: true, opacity: .28, depthWrite: false, side: T.DoubleSide }), 0, -2.8, 0, false);
 g.userData = { lamps, beam }; return g;
}
function reindeer(x) {
 const b = beast("#9a6a43", "#d9b48a", 1.1, { ears: .14, tail: .14, bushy: .07 }); b.position.x = x;
 for (const z of [-.1, .1]) { stick(b.userData.head, "#e8d9b8", [0, .16, z], [-.08, .52, z * 2.4], .03); stick(b.userData.head, "#e8d9b8", [-.05, .34, z * 1.7], [.14, .46, z * 2], .025); }
 return b;
}

/* ---- the roof and the ground, in the house's own measure ---- */
const roofRidge = (u) => V3(BX + u * BS, 8.34 * BS, BZ);                        // u: along the ridge, -4.3 .. 4.3
const chimneyTop = () => V3(BX + 2.7 * BS, 9.66 * BS, BZ - .9 * BS);
const DOOR = [BX, BZ + 3.95 * BS];                                              // on the step, in front of the door
const LEFT_GAP = [-9.6, 5.1], LEFT_IN = [-7.8, 4.1], DRIVE_END = [2, 11.4];

const MORE_ACTS = {
 /* 1. after dark: someone goes from room to room, the lights following them */
 rooms: { when: (e) => e.dark, make() {
  const rooms = shuffle(seenPanes()).slice(0, 4), each = 3.4; let who = null, at = -1;
  return (t) => {
   const n = Math.floor((t - 1) / each), u = (t - 1) / each - n;
   if (t < 1) { FIXED.panes.forEach((p) => light(p, 1 - .9 * t)); return true; }
   if (n !== at) { if (who) gone(who); who = null; at = n; if (n < rooms.length) who = figure(rooms[n]); }
   FIXED.panes.forEach((p) => light(p, p === rooms[n] && u > .08 && u < .94 ? 1.25 : .1));
   if (who) { const w = rooms[n].w / 2 - .26; who.position.x = -w + 2 * w * smooth((u - .1) / .8) * 1; who.position.y = Math.abs(Math.sin(t * 7)) * .03; who.visible = u > .1 && u < .92; }
   if (n >= rooms.length) { lightsBack(); return false; }
   return true; }; } },

 /* 2. someone comes to the window and waves at you */
 wave: { when: () => true, make() {
  const p = upstairs(shuffle(seenPanes())), who = figure(p), fx = puffs(); let hearts = 0;
  return (t, dt) => {
   const inK = smooth(t / 1.2), out = smooth((t - 5.6) / 1.2); who.position.x = (-p.w / 2) * (1 - inK) + (p.w / 2) * out; who.scale.setScalar(Math.max(.001, inK * (1 - out)));
   who.userData.arm.visible = t > 1.5 && t < 5.4; who.userData.arm.rotation.z = -.5 + Math.sin(t * 9) * .55;
   if (t > 3.2 && hearts < 3 && t > 3.2 + hearts * .5) { fx.add(emote("♥", "#ff5c98", .7), paneAt(p, .3, .4, .5)); hearts++; }
   fx.step(dt); if (t > 7.5) { gone(who); fx.clear(); return false; } return true; }; } },

 /* 3. someone is singing in the bath: steam and a few notes out of an upstairs window */
 singer: { when: (e) => e.hour >= 6 && e.hour < 10, make() {
  const p = upstairs(seenPanes()), who = figure(p, "#f0c3a0"), fx = puffs(); let next = .8;
  return (t, dt) => {
   who.position.y = Math.abs(Math.sin(t * 4)) * .09; who.userData.head.position.x = Math.sin(t * 2) * .07; who.userData.arm.visible = t % 3 > 1.6; who.userData.arm.rotation.z = -.2;
   light(p, 1.3);
   if (t > next && t < 9) { next += .55; fx.add(emote(oneOf(["♪", "♫", "♬"]), oneOf(["#ffd23e", "#9be0ff", "#ff9ac0"]), .8), paneAt(p, between(-.4, .4), .5, .4), 1, 1.8);
     const s = ball(LIFE, "#ffffff", 0, 0, 0, .16); fx.add(s, paneAt(p, between(-.5, .5), .2, .3), .7, 1.4); }
   if (t > 8.4 && t - dt <= 8.4) fx.add(emote("LAAA!", "#ffd23e", 1.3), paneAt(p, 0, .9, .6), .5, 2);
   fx.step(dt); if (t > 11) { gone(who); fx.clear(); lightsBack(); return false; } return true; }; } },

 /* 4. a kitchen disco */
 party: { when: (e) => e.dark && e.hour >= 18, make() {
  const rooms = seenPanes().slice(0, 4), guests = rooms.map((p) => figure(p)), fx = puffs(), hues = ["#ff3d7f", "#3dd6ff", "#7dff5a", "#ffd23e", "#b06bff"]; let next = .3;
  return (t, dt) => {
   const beat = Math.floor(t * 3);
   FIXED.panes.forEach((p, i) => light(p, 1.3, hues[(beat + i * 2) % hues.length]));
   guests.forEach((g, i) => { g.position.set(Math.sin(t * 4.7 + i * 2) * .22, Math.abs(Math.sin(t * 9.4 + i)) * .12, .13); g.userData.arm.visible = true; g.userData.arm.rotation.z = Math.sin(t * 9.4 + i * 3) * .9; });
   if (t > next && t < 9) { next += .45; fx.add(emote(oneOf(["♪", "♫"]), oneOf(hues), .9), paneAt(oneOf(rooms), 0, .5, .6), 1.3); }
   fx.step(dt); if (t > 10.5) { guests.forEach(gone); fx.clear(); lightsBack(); return false; } return true; }; } },

 /* 5. the curtain twitcher */
 nosy: { when: () => true, make() {
  const p = seenPanes()[0], g = group(p.g, 0, 0, .15), cloth = fm("#8e3b5a");
  const halves = [-1, 1].map((s) => ({ s, m: bx(g, cloth, p.w / 2, p.h, .02, 0, 0, .02) }));
  const eyes = group(g, 0, .12, 0); for (const x of [-.09, .09]) { add(eyes, new T.CircleGeometry(.075, 12), fm("#ffffff"), x, 0, .001, false); add(eyes, new T.CircleGeometry(.035, 10), fm("#141821"), x, 0, .003, false); }
  return (t) => {
   const shut = t < 1 ? smooth(t) : t > 8 ? 1 - smooth(t - 8) : 1;
   const gap = t < 2 ? 0 : t < 6.3 ? .17 * smooth((t - 2) / .8) : .17 * (1 - smooth((t - 6.3) / .15));
   halves.forEach(({ s, m }) => { m.scale.x = Math.max(.001, shut - gap * 2 / p.w * 1.6); m.position.x = s * (p.w / 2 - (p.w / 2) * m.scale.x / 2); });
   eyes.visible = gap > .08; eyes.position.x = t < 3.4 ? 0 : t < 4.6 ? -.07 : t < 5.8 ? .07 : 0;
   eyes.scale.y = Math.sin(t * 2.1) > .96 ? .15 : 1;
   if (t > 9.2) { gone(g); return false; } return true; }; } },

 /* 6. the window cleaner: walks in, leans the ladder, climbs, polishes, sparkles */
 cleaner: { when: (e) => e.day && !e.rain, make() {
  const p = upstairs(seenPanes()), f = faceOf(p), pos = HOUSE.worldToLocal(f.pos.clone()), n = f.n.clone().applyQuaternion(HOUSE.quaternion.clone().invert()).setY(0).normalize();
  const base = V3(pos.x + n.x * 1.5, 0, pos.z + n.z * 1.5), side = n.z < -.5 ? [[-5, 1], [-5, -4.6]] : n.x > .5 || n.z > .5 ? [[-4.5, 4.4], [1, 4.4]] : [[-5.4, 1.5]];
  const r = route([LEFT_GAP, LEFT_IN, ...side, [base.x + n.x * .1, base.z + n.z * .1]]), man = person("#2f9e8f"), size = man.userData.k;
  const top = V3(pos.x + n.x * .25, pos.y - .45, pos.z + n.z * .25), lad = group(), rails = top.clone().sub(base), L = rails.length();
  for (const z of [-.27, .27]) stick(lad, "#c9ced8", [z, 0, 0], [z, L, 0], .045);
  for (let y = .3; y < L; y += .34) stick(lad, "#c9ced8", [-.27, y, 0], [.27, y, 0], .03);
  const lean = new T.Quaternion().setFromUnitVectors(V3(0, 1, 0), rails.clone().normalize()).multiply(new T.Quaternion().setFromAxisAngle(V3(0, 1, 0), Math.atan2(n.x, n.z)));
  const bucket = group(man, .1, .55, .45); add(bucket, new T.CylinderGeometry(.17, .13, .3, 10), lm("#3b8ce8"), 0, 0, 0);
  const walk = r.len / 2.8, fx = puffs(); let next = 0;
  return (t, dt) => {
   const [i, u, k] = part(t, [walk, .9, 2.2, 4.5, 2, .8, walk]);
   lad.visible = true;
   if (i === 0) { tread(man, r, u * 2.8); lad.position.set(man.position.x - .2, .9, man.position.z); lad.quaternion.setFromAxisAngle(V3(0, 0, 1), 1.45); man.scale.setScalar(size * Math.max(.001, smooth(u * 2))); }
   else if (i === 1) { man.position.copy(base).addScaledVector(n, .35); turn(man, heading(-n.x, -n.z), dt); stepOut(man, 0, 0); lad.position.copy(base); lad.quaternion.slerp(lean, smooth(k)); }
   else if (i === 2 || i === 3 || i === 4) { const up = i === 2 ? k * .7 : i === 3 ? .7 : .7 * (1 - k); lad.position.copy(base); lad.quaternion.copy(lean);
     man.position.copy(base).lerp(top, up).addScaledVector(n, .28); man.rotation.y = heading(-n.x, -n.z); stepOut(man, i === 3 ? 0 : u * 9, i === 3 ? 0 : .5);
     if (i === 3) { man.userData.arms[1].rotation.z = 2.2 + Math.sin(t * 6) * .6; man.userData.arms[1].rotation.x = Math.cos(t * 6) * .4; if (u > next) { next = u + .28; fx.add(spark(V3(0, 0, 0), oneOf(["#ffffff", "#bfe8ff"]), .09), paneAt(p, between(-.5, .5), between(-.4, .4), .3), .15, .7); } } }
   else if (i === 5) { man.userData.arms[1].rotation.x = 0; man.position.copy(base).addScaledVector(n, .35); lad.position.copy(base); lad.quaternion.slerp(new T.Quaternion().setFromAxisAngle(V3(0, 0, 1), 1.45), smooth(k)); }
   else { const d = r.len - u * 2.8; tread(man, r, d); man.rotation.y += Math.PI; lad.position.set(man.position.x - .2, .9, man.position.z); lad.quaternion.setFromAxisAngle(V3(0, 0, 1), 1.45); man.scale.setScalar(size * Math.max(.001, smooth(d / 1.3))); }
   fx.step(dt); if (i > 6) { gone(man); gone(lad); fx.clear(); return false; } return true; }; } },

 /* 7. a cat strolls the ridge of the roof, has a wash and a stretch */
 roofcat: { when: (e) => !e.rain, make() {
  const [fur, chest] = oneOf([["#e08a35", "#f7e3c4"], ["#2b2d35", "#f4f4f2"], ["#8d8f98", "#e9e9e6"]]), cat = beast(fur, chest, 1.05, { ears: .17, tail: .75, bushy: .06 }), u = cat.userData, size = u.k;
  return (t) => {
   const [i, s, k] = part(t, [3.5, 3, 1.6, 2.6]);
   const x = i === 0 ? -4.2 + 4.6 * k : i < 3 ? .4 : .4 + 3.7 * k;
   cat.position.copy(roofRidge(x)); cat.rotation.y = i === 1 ? heading(0, 1) * smooth(s * 2) : i === 2 ? heading(0, 1) * (1 - smooth(s * 2)) : 0;
   trot(cat, t * 8, i === 0 || i === 3 ? 1 : 0); u.tail.rotation.x = Math.sin(t * (i === 1 ? 2.5 : 5)) * .5;
   u.head.position.y = i === 1 && s > .8 ? .66 + Math.abs(Math.sin(t * 9)) * .07 : .76; u.head.rotation.z = i === 1 && s > .8 ? -.5 : 0;
   cat.scale.setScalar(size * Math.max(.001, smooth(Math.min(t / .8, (10.7 - t) / .8))));
   if (i === 2) { const b = Math.sin(k * Math.PI); cat.scale.set(size * (1 + .25 * b), size * (1 - .2 * b), size); }
   if (i > 3) { gone(cat); return false; } return true; }; } },

 /* 8. an owl on the chimney, turning its head further than seems wise */
 owl: { when: (e) => e.dark, make() {
  const owl = owlModel(), u = owl.userData, perch = chimneyTop(), from = V3(-11, 10, 4), to = V3(9, 12, -6), fx = puffs(); let said = 0;
  return (t, dt) => {
   const [i, s, k] = part(t, [2.5, 6.5, 2.5]);
   if (i === 0) { owl.position.copy(from).lerp(perch, 1 - (1 - k) * (1 - k)); owl.position.y += Math.sin(k * Math.PI) * 1.5; owl.rotation.y = heading(perch.x - from.x, perch.z - from.z); }
   else if (i === 1) { owl.position.copy(perch); turn(owl, heading(.3, 1), dt, 3); u.head.rotation.y = s < 2.5 ? 0 : s < 5 ? smooth((s - 2.5) / 2.5) * Math.PI * 2 : 0; u.head.scale.y = Math.sin(t * 1.7) > .97 ? .7 : 1;
     if ((said === 0 && s > 1) || (said === 1 && s > 5.2)) { said++; fx.add(emote("hoo hoo", "#e8e0ff", .9), perch.clone().add(V3(.6, 1.4, 0)), .5, 1.8); } }
   else { owl.position.copy(perch).lerp(to, k * k); owl.position.y += Math.sin(k * Math.PI); owl.rotation.y = heading(to.x - perch.x, to.z - perch.z); }
   u.wings.forEach((w, n) => w.rotation.x = i === 1 ? 0 : (n ? -1 : 1) * (1.2 + Math.sin(t * 16) * .8));
   fx.step(dt); if (i > 2) { gone(owl); fx.clear(); return false; } return true; }; } },

 /* 9. a fox: creeps up, pounces on nothing much, and leaves with somebody's sock */
 fox: { when: (e) => e.dark || e.hour < 7, make() {
  const fox = beast("#d9641f", "#f6ead8", 1.45, { ears: .28, tail: .85, bushy: .14 }), u = fox.userData, size = u.k;
  const prey = [-4.2, 5.4], a = route([LEFT_GAP, LEFT_IN, [-6, 5.6]]), b = route([prey, [-5.6, 4.2], LEFT_IN, LEFT_GAP]);
  const sock = group(); stick(sock, "#e8343f", [0, 0, 0], [0, -.3, 0], .07); stick(sock, "#ffffff", [0, -.3, 0], [.16, -.34, 0], .07); sock.position.set(prey[0], .4, prey[1]);
  return (t) => {
   const [i, s, k] = part(t, [a.len / 2.2, 2, .8, 1.4, b.len / 3]);
   let y = 0, d = 0;
   if (i === 0) { d = s * 2.2; place(fox, a, d); trot(fox, d * 5); fox.scale.setScalar(size * Math.max(.001, smooth(d / 1.3))); }
   else if (i === 1) { fox.position.set(-6, 0, 5.6); fox.rotation.y = heading(prey[0] + 6, prey[1] - 5.6); trot(fox, 0, 0); fox.scale.set(size, size * (1 - .25 * smooth(s * 2)), size); u.tail.rotation.x = Math.sin(t * 14) * .35 * (s > .8 ? 1 : 0); }
   else if (i === 2) { fox.position.set(-6 + (prey[0] + 6) * k, Math.sin(k * Math.PI) * 1.8, 5.6 + (prey[1] - 5.6) * k); fox.rotation.z = Math.cos(k * Math.PI) * .6; fox.scale.setScalar(size); }
   else if (i === 3) { fox.position.set(prey[0], 0, prey[1]); fox.rotation.z = 0; u.head.position.y = .76 - Math.sin(k * Math.PI) * .5; }
   else { d = s * 3; place(fox, b, d, Math.abs(Math.sin(t * 8)) * .08); trot(fox, d * 5); u.head.position.y = .82; fox.scale.setScalar(size * Math.max(.001, smooth((b.len - d) / 1.3)));
     fox.updateMatrixWorld(true); sock.position.copy(LIFE.worldToLocal(u.head.localToWorld(V3(.3, -.05, 0)))); sock.visible = d < b.len - .6; }
   y = y || 0;
   if (i > 4) { gone(fox); gone(sock); return false; } return true; }; } },

 /* 10. a squirrel climbs the topiary and drops an acorn on its nose */
 squirrel: { dino: true, when: (e) => e.day && !e.rain && dinoHome(), make() {
  const d = FIXED.dino; d.updateMatrix(); const rest = d.rotation.z;
  const headTop = V3(.82, 2.0, 0).applyMatrix4(d.matrix), nose = V3(1.35, 1.75, 0).applyMatrix4(d.matrix);
  const sq = beast("#a9632c", "#f0d9bd", .9, { ears: .18, tail: .9, bushy: .17 }), size = sq.userData.k, nut = ball(LIFE, "#c08a3e", 0, 0, 0, .14, .17, .14);
  const r = route([LEFT_GAP, LEFT_IN, [-4, 6], [0, 9.4], [4, 8], [d.position.x - 1.3, d.position.z + .4]]), from = V3(d.position.x - 1.3, 0, d.position.z + .4), fx = puffs();
  return (t, dt) => {
   const [i, s, k] = part(t, [r.len / 5, .9, 2.4, .5, 1.6, .9, r.len / 5]);
   nut.visible = i >= 2 && i <= 4;
   if (i === 0) { place(sq, r, s * 5, Math.abs(Math.sin(t * 11)) * .25); trot(sq, t * 18); sq.scale.setScalar(size * Math.max(.001, smooth(s * 2))); }
   else if (i === 1) { sq.position.copy(from).lerp(headTop, k); sq.position.y += Math.sin(k * Math.PI) * 1.2; sq.rotation.y = heading(headTop.x - from.x, headTop.z - from.z); }
   else if (i === 2) { sq.position.copy(headTop); trot(sq, 0, 0); sq.userData.tail.rotation.x = Math.sin(t * 6) * .3; nut.position.copy(headTop).add(V3(.3, .75 + Math.abs(Math.sin(t * 12)) * .05, .2)); }
   else if (i === 3) { nut.position.copy(headTop).lerp(nose, k); nut.position.y += .5 * (1 - k * k); }
   else if (i === 4) { if (s - dt <= 0) fx.add(emote("BONK", "#ffd23e", 1.1), nose.clone().add(V3(0, 1.2, 0)), .6, 1.4); nut.position.copy(nose); nut.position.y = Math.max(.15, nose.y - s * s * 3); d.rotation.z = rest + Math.sin(s * 30) * .12 * Math.max(0, 1 - s); }
   else if (i === 5) { d.rotation.z = rest; sq.position.copy(headTop).lerp(from, k); sq.position.y += Math.sin(k * Math.PI) * .8; }
   else { const dd = r.len - s * 5; place(sq, r, Math.max(0, dd), Math.abs(Math.sin(t * 11)) * .25); sq.rotation.y += Math.PI; trot(sq, t * 18); sq.scale.setScalar(size * Math.max(.001, smooth(dd / 1.3))); }
   fx.step(dt); if (i > 6) { d.rotation.z = rest; gone(sq); gone(nut); fx.clear(); return false; } return true; }; } },

 /* 11. frogs out in the wet */
 frogs: { when: (e) => e.rain, make() {
  const frogs = [0, 1, 2].map((i) => { const g = frogModel(), z = between(4, 7.5); return { g, at: i * 1.1, x: -7 - i * .4, z, dz: between(-.12, .12) }; }), fx = puffs(); let next = 2;
  return (t, dt) => {
   frogs.forEach((f, i) => { const u = Math.max(0, t - f.at), hop = Math.floor(u / 1.1), k = Math.min(1, (u - hop * 1.1) / .45), x = f.x + (hop + smooth(k)) * .85;
     f.g.position.set(x, Math.sin(k * Math.PI) * .9, f.z + Math.sin(hop + i) * .3 + f.dz * u); f.g.rotation.y = Math.sin(hop * 2 + i) * .4; f.g.userData.throat.scale.setScalar(k >= 1 ? .1 + Math.max(0, Math.sin(u * 9)) * .12 : .09);
     f.g.scale.setScalar(1.6 * Math.max(.001, smooth(Math.min(u, (11 - t) / 1)))); });
   if (t > next && t < 9.5) { next += 1.6; const f = oneOf(frogs); fx.add(emote("ribbit", "#b8ff8a", .8), f.g.position.clone().add(V3(0, 1.3, 0)), .4, 1.3); }
   fx.step(dt); if (t > 11) { frogs.forEach((f) => gone(f.g)); fx.clear(); return false; } return true; }; } },

 /* 12. a snail crosses the front lawn, very slowly, and then isn't slow at all */
 snail: { when: (e) => e.rain || e.dark, make() {
  const g = snailModel(), fx = puffs(), x = 8.2; let next = 0, boom = false;
  g.rotation.y = heading(0, 1);
  return (t, dt) => {
   const slow = 11, from = -3.4, z = from + Math.min(t, slow) * .3 + (t > slow + 1.2 ? Math.pow(t - slow - 1.2, 2) * 9 : 0);      // across the view
   g.position.set(x, 0, z); g.userData.eyes.forEach((e, i) => e.rotation.z = Math.sin(t * 1.3 + i * 2) * .25 - (t > slow + 1.2 ? .8 : 0));
   g.scale.setScalar(3 * Math.max(.001, smooth(Math.min(t, (3.6 - z) / 1.5))));
   if (t < slow && t > next) { next += .7; fx.add(spark(V3(0, 0, 0), "#dff4ff", .08), V3(x, .08, z - 1.1), .02, 4); }
   if (t > slow && !boom) { boom = true; fx.add(emote("...!", "#ffffff", .9), V3(x, 2.4, z), .2, 1.1); }
   if (t > slow + 1.2) for (let i = 0; i < 2; i++) fx.add(spark(V3(0, 0, 0), oneOf(["#ff9440", "#ffd23e"]), .16), V3(x + between(-.2, .2), between(.1, .6), z - 1.1 - i * .4), .1, .5);
   fx.step(dt); if (z > 3.6 && t > slow + 2.4) { gone(g); fx.clear(); return false; } return true; }; } },

 /* 13. a dash from the car in the rain: the umbrella has other ideas */
 brolly: { when: (e) => e.rain, make() {
  const man = person("#e0962a"), size = man.userData.k, umb = group(man, .1, 1.45, .3); stick(umb, "#2a2e38", [0, 0, 0], [0, 1.05, 0], .03);
  const shade = add(umb, new T.ConeGeometry(.85, .4, 8, 1, true), lm("#d8232f", { side: T.DoubleSide }), 0, 1.1, 0);
  const r = route([[1.4, 7], [.2, 6], [BX, 4.6], DOOR]), mid = r.len * .5, fx = puffs(); let said = false;
  return (t, dt) => {
   const [i, s, k] = part(t, [mid / 2.6, 2.6, (r.len - mid) / 3.6, 1.2]);
   const d = i === 0 ? s * 2.6 : i === 1 ? mid : mid + Math.min(1, i === 2 ? k : 1) * (r.len - mid);
   tread(man, r, d); man.userData.arms[1].rotation.z = 2.5; man.scale.setScalar(size * Math.max(.001, smooth(Math.min(t, i >= 3 ? 1 - k : 1))));
   const flip = i === 1 ? smooth(s * 4) : i > 1 ? 1 : 0; shade.rotation.z = flip * Math.PI; shade.position.y = 1.1 + flip * .25; umb.rotation.z = i === 1 ? Math.sin(t * 17) * .35 * (s < 1.8 ? 1 : 0) : 0;
   if (i === 1 && !said && s > .4) { said = true; fx.add(emote("oh NO", "#ffffff", 1.1), man.position.clone().add(V3(0, 3, 0)), .3, 1.8); }
   fx.step(dt); if (i > 3) { gone(man); fx.clear(); return false; } return true; }; } },

 /* 14. mowing the lawn, until the mower decides to leave */
 mower: { when: (e) => e.day && !e.rain && e.hour >= 9, make() {
  const man = person("#3b8ce8"), size = man.userData.k, m = group(); bx(m, lm("#d8232f"), .7, .28, .6, 0, .3, 0); ball(m, "#2a2e38", .05, .52, 0, .2);
  for (const x of [-.3, .3]) for (const z of [-.33, .33]) add(m, new T.CylinderGeometry(.15, .15, .1, 10), lm("#1d212b"), x, .15, z).rotation.x = Math.PI / 2;
  stick(m, "#2a2e38", [-.34, .35, 0], [-.95, 1.05, 0], .035);
  const cut = mat("#a9d283", { transparent: true, opacity: .9 }), stripes = [], r = route([[-6.8, 4.4], [-2.6, 4.6], [-2.4, 5.6], [-6.6, 5.9]]), flee = route([[-6.6, 5.9], [-4, 7], [-.5, 8.6], [-3, 9], LEFT_IN, LEFT_GAP]), fx = puffs();
  let done = 0, told = false;
  return (t, dt) => {
   const [i, s] = part(t, [r.len / 1.5, 1.4, flee.len / 4.2, 1.5]);
   if (i === 0) { const d = s * 1.5; place(m, r, d); tread(man, r, d - 1.15); man.userData.arms.forEach((a) => a.rotation.z = 1);
     man.scale.setScalar(size * Math.max(.001, smooth(t))); m.scale.setScalar(Math.max(.001, smooth(t)));
     if (d > done) { done += .4; const at = r.at(d), patch = bx(LIFE, cut, .46, .02, .62, at.p.x, .015, at.p.z); patch.rotation.y = at.r; stripes.push(patch); } }
   else if (i === 1) { m.position.y = Math.abs(Math.sin(t * 30)) * .09; m.rotation.z = Math.sin(t * 26) * .08; stepOut(man, 0, 0); if (s - dt <= 0) fx.add(emote("BRRRM!", "#ffd23e", 1), m.position.clone().add(V3(0, 1.8, 0)), .4, 1.3); }
   else { const d = i === 2 ? s * 4.2 : flee.len; place(m, flee, d); m.rotation.z = 0; tread(man, flee, d - 2.4); man.userData.arms.forEach((a, n) => a.rotation.z = 2.4 + Math.sin(t * 15 + n * 3) * .5);
     if (!told && i === 2 && s > .5) { told = true; fx.add(emote("oi!!", "#ffffff", 1), man.position.clone().add(V3(0, 2.8, 0)), .5, 1.6); }
     m.visible = d < flee.len - .1; man.scale.setScalar(size * Math.max(.001, i === 2 ? smooth((flee.len - d + 2.4) / 1.5) : 1 - smooth(s / 1.2)));
     if (i >= 3) stripes.forEach((p) => p.scale.z = Math.max(.001, 1 - smooth(s / 1.4))); }
   fx.step(dt); if (i > 3) { gone(man); gone(m); stripes.forEach(gone); cut.dispose(); fx.clear(); return false; } return true; }; } },

 /* 15. a kite, and the one thing on the plot it can get stuck on */
 kite: { when: (e) => e.day && !e.rain, make() {
  const kid = person("#7a5bd6", "#33415e", .7), kite = kiteModel(), u = kite.userData, stand = V3(-5.2, 0, 4.6), pylon = V3(2.1, 9.6 * .74, -8.8), fx = puffs(); let told = false;
  kid.position.copy(stand);
  return (t, dt) => {
   const [i, s, k] = part(t, [6, 2, 3.5, 3]);
   const air = V3(-4.5 + Math.sin(t * 1.3) * 2.2, 7.4 + Math.sin(t * 2.6) * 1.1, 1.5 + Math.cos(t * .9) * 1.5);
   if (i === 0) { kite.position.copy(stand).add(V3(0, 1.6, 0)).lerp(air, smooth(s / 2)); }
   else if (i === 1) { kite.position.copy(air).lerp(pylon, smooth(k)); }
   else if (i === 2) { kite.position.copy(pylon); kite.position.x += Math.sin(t * 20) * .12 * (Math.sin(t * 3) > 0 ? 1 : 0); if (!told) { told = true; fx.add(emote("uh oh", "#ffffff", 1), stand.clone().add(V3(0, 2.4, 0)), .4, 2.4); } kid.position.y = s > 1.5 ? Math.abs(Math.sin(t * 9)) * .2 : 0; }
   else { kite.position.copy(pylon).add(V3(-s * 1.5, s * 2.5, s * 1.2)); kid.position.y = 0; }
   kid.rotation.y = heading(kite.position.x - stand.x, kite.position.z - stand.z); kid.userData.arms[1].rotation.z = i < 3 ? 2 + Math.sin(t * 5) * .25 : 3;
   kite.quaternion.copy(CAM.quaternion); kite.rotateZ(Math.sin(t * 3) * .25);
   u.bows.forEach((b, n) => b.position.copy(kite.position).add(V3(Math.sin(t * 6 - n) * .25, -.75 - n * .38, 0)));
   const hand = stand.clone().add(V3(0, 1.25 + kid.position.y, 0)); u.string.geometry.setFromPoints([i < 3 ? hand : kite.position.clone().add(V3(.4, -2.6, 0)), kite.position]);
   kid.scale.setScalar(kid.userData.k * Math.max(.001, smooth(Math.min(t, (14.5 - t) / .8))));
   fx.step(dt); if (i > 3) { gone(kid); gone(kite); u.bows.forEach(gone); u.string.material.dispose(); gone(u.string); fx.clear(); return false; } return true; }; } },

 /* 16. tea is here: a scooter, a box, somebody at the door */
 pizza: { when: (e) => e.hour >= 17 && e.hour < 22, make() {
  const bike = scooter(), u = bike.userData, size = bike.scale.x, inR = route([DRIVE_END, [.1, 9.2], [0, 5.4], [-.2, 3.8]]), outR = route([[-.2, 3.8], [-2, 4.4], [-.9, 6], [-.1, 9], DRIVE_END]);
  const who = person("#2f9e8f"), box = soft(LIFE, .7, .12, .7, lm("#c98a4a"), 0, 0, 0, .03), fx = puffs(); who.position.set(DOOR[0], 0, DOOR[1] - .2); who.rotation.y = heading(.3, 1);
  const v = 3, arrive = inR.len / v; let rolled = 0, yum = false;
  return (t, dt) => {
   const [i, s, k] = part(t, [arrive, 3.4, outR.len / v]);
   const home = i === 1 ? smooth(Math.min(s / .6, (3.4 - s) / .6)) : 0; who.scale.setScalar(who.userData.k * Math.max(.001, home)); who.visible = home > .02;
   box.visible = i === 1 && s > .5;
   if (i === 0) { const d = s * v; place(bike, inR, d); rolled = d; bike.scale.setScalar(size * Math.max(.001, smooth(d / 1.5))); }
   else if (i === 1) { box.position.set(-.4, 1.05, 3.1).lerp(V3(DOOR[0] + .15, 1.05, DOOR[1] + .2), smooth((s - .9) / .9)); who.userData.arms[1].rotation.z = 1.4; u.box.scale.y = s < .5 ? 1.5 : 1;
     if (!yum && s > 2) { yum = true; fx.add(emote("yum!", "#ffd23e", 1), who.position.clone().add(V3(0, 2.6, 0)), .5, 1.5); } }
   else { const d = outR.len * k; place(bike, outR, d); rolled = inR.len + d; bike.scale.setScalar(size * Math.max(.001, smooth((outR.len - d) / 1.5))); }
   u.wheels.forEach((w) => w.rotation.z = -rolled / .3);
   fx.step(dt); if (i > 2) { gone(bike); gone(who); gone(box); fx.clear(); return false; } return true; }; } },

 /* 17. visitors from further away, who are only interested in the topiary */
 ufo: { dino: true, when: (e) => e.dark && dinoHome(), make() {
  const d = FIXED.dino, rest = d.position.clone(), rot = d.rotation.y, tip = d.rotation.z, ship = saucer(), u = ship.userData, high = V3(rest.x, 8, rest.z), fx = puffs(); let said = 0;
  return (t, dt) => {
   const [i, s, k] = part(t, [3, 1, 3.5, 1.2, 2.2, 1, 2]);
   if (i === 0) ship.position.set(-16, 14, -4).lerp(high, 1 - Math.pow(1 - k, 3)); else if (i < 6) ship.position.copy(high).add(V3(Math.sin(t * 2) * .15, Math.sin(t * 3) * .2, 0)); else ship.position.copy(high).lerp(V3(18, 16, 2), k * k * k);
   ship.rotation.y += dt * 2.5; u.lamps.forEach((l, n) => l.material.color.set((Math.floor(t * 6) + n) % 3 ? "#ffd23e" : "#ff5c98")); u.beam.visible = i >= 1 && i <= 4;
   const lift = i === 2 ? smooth(k) * 4.2 : i === 3 ? 4.2 : i === 4 ? 4.2 * Math.max(0, 1 - k * k * 2.2) : 0;
   d.position.y = lift + (i === 4 && k > .68 ? Math.abs(Math.sin((k - .68) * 20)) * .5 * (1 - k) * 3 : 0); d.rotation.y = i === 2 || i === 3 ? rot + t * 3 : rot; d.rotation.z = i === 3 ? Math.sin(t * 8) * .2 : tip;
   if (said === 0 && i === 3) { said = 1; fx.add(emote("??", "#a8ffd0", 1.3), ship.position.clone().add(V3(0, 1.8, 0)), .3, 1.5); }
   if (said === 1 && i === 4 && k > .7) { said = 2; fx.add(emote("rejected!", "#ffffff", 1), V3(rest.x, 3.8, rest.z), .4, 1.8); }
   fx.step(dt); if (i > 6) { d.position.copy(rest); d.rotation.y = rot; d.rotation.z = tip; u.lamps.forEach((l) => l.material.dispose()); u.beam.material.dispose(); gone(ship); fx.clear(); return false; } return true; }; } },

 /* 18. Christmas: a sleigh on the roof and somebody down the chimney */
 santa: { when: (e) => e.dark && e.month === 11, make() {
  const sleigh = group(); soft(sleigh, 1.4, .55, .8, lm("#c8102e"), -.9, .2, 0, .14); for (const z of [-.42, .42]) stick(sleigh, "#e8c56a", [-1.8, .06, z], [.1, .06, z], .045);
  ball(sleigh, "#8a6438", -1.45, .95, 0, .34); const deer = [.7, 1.9].map((x) => { const b = reindeer(x); sleigh.add(b); return b; }); ball(deer[1].userData.head, "#ff2a2a", .3, -.03, 0, .08);
  const santa = group(sleigh, -.85, .7, 0); ball(santa, "#c8102e", 0, .25, 0, .3, .34, .3); ball(santa, "#f0c3a0", .06, .72, 0, .18); ball(santa, "#ffffff", .18, .62, 0, .14, .12, .16); add(santa, new T.ConeGeometry(.18, .4, 8), lm("#c8102e"), 0, 1.02, 0); ball(santa, "#ffffff", 0, 1.24, 0, .08);
  const land = roofRidge(-1.6), from = V3(-20, 14, 8), away = V3(20, 16, -8), chim = chimneyTop(), fx = puffs(); let ho = 0;
  return (t, dt) => {
   const [i, s, k] = part(t, [4, 1, 1.3, 2.4, 1.3, 1, 4]);
   if (i === 0) { sleigh.position.copy(from).lerp(land, 1 - (1 - k) * (1 - k)); sleigh.position.y += Math.sin(k * Math.PI) * 2; }
   else if (i < 6) sleigh.position.copy(land); else { sleigh.position.copy(land).lerp(away, k * k); sleigh.position.y += Math.sin(k * Math.PI) * 1.5; }
   deer.forEach((b) => trot(b, t * 14, i === 0 || i === 6 ? 1 : 0));
   const seat = V3(-.85, .7, 0), flue = chim.clone().sub(land);
   if (i === 2) { santa.position.copy(seat).lerp(flue.clone().add(V3(0, .1, 0)), k); santa.position.y += Math.sin(k * Math.PI) * 1.4; santa.scale.setScalar(1); }
   else if (i === 3) { santa.position.copy(flue); santa.position.y += .1 - Math.min(1, s / .5) * 1.1 + Math.max(0, (s - 1.9) / .5) * 1.1; santa.scale.setScalar(Math.max(.001, 1 - smooth(Math.min(s / .5, (2.4 - s) / .5)))); if (s > .6 && s < 1.9) fx.add(spark(V3(0, 0, 0), oneOf(["#ffd23e", "#ffffff", "#7dff5a"]), .07), chim.clone().add(V3(between(-.4, .4), .1, between(-.3, .3))), 1.2, .8); }
   else if (i === 4) { santa.scale.setScalar(1); santa.position.copy(flue).lerp(seat, k); santa.position.y += Math.sin(k * Math.PI) * 1.4; }
   else santa.position.copy(seat);
   if ((ho === 0 && i === 1) || (ho === 1 && i === 6 && s > .4)) { ho++; fx.add(emote("ho ho ho!", "#ffffff", 1.3), sleigh.position.clone().add(V3(0, 3, 0)), .5, 2); }
   fx.step(dt); if (i > 6) { gone(sleigh); fx.clear(); return false; } return true; }; } },

 /* 19. a mole, three holes and no plan */
 moles: { when: (e) => !e.rain, make() {
  const spots = shuffle([[-6.2, 4.4], [-4.4, 6.3], [-3.1, 4.6], [-5.2, 5.2]]).slice(0, 3);
  const hills = spots.map(([x, z]) => { const h = group(LIFE, x, 0, z); ball(h, "#6e5136", 0, .02, 0, .55, .26, .55); for (let i = 0; i < 6; i++) ball(h, "#5a4028", Math.cos(i) * .55, .05, Math.sin(i) * .55, .09); h.scale.setScalar(.001); return h; });
  const mole = group(); mole.scale.setScalar(1.5); ball(mole, "#4a4550", 0, .2, 0, .24, .34, .24); ball(mole, "#ff9ab0", .24, .34, 0, .09); for (const z of [-.09, .09]) { ball(mole, "#141821", .18, .47, z, .035); ball(mole, "#ff9ab0", .15, .12, z * 2.6, .1, .05, .09); }
  return (t) => {
   hills.forEach((h, i) => h.scale.setScalar(Math.max(.001, smooth((t - i * .9) / .7) * (1 - smooth((t - 11.5) / .8)))));
   const n = Math.floor((t - 2.8) / 2.2), u = (t - 2.8) / 2.2 - n;
   mole.visible = n >= 0 && n < 4;
   if (mole.visible) { const [x, z] = spots[[0, 2, 1, 2][n]]; mole.position.set(x, -.7 + .85 * smooth(Math.min(u / .2, (1 - u) / .2)), z); mole.rotation.y = heading(.4, 1) + (u > .35 && u < .55 ? .9 : u >= .55 && u < .75 ? -.9 : 0); }
   if (t > 12.5) { hills.forEach(gone); gone(mole); return false; } return true; }; } },

 /* 20. a kick-about that ends at a window */
 football: { when: (e) => e.day && !e.rain, make() {
  // a ground floor window, the one nearest the front, kicked at from an angle so the inverter doesn't hide the game
  const p = seenPanes().slice().sort((a, b) => a.g.position.y - b.g.position.y || faceOf(b).pos.z - faceOf(a).pos.z)[0], f = faceOf(p), hit = paneAt(p, 0, 0, .35), n = f.n.clone().applyQuaternion(HOUSE.quaternion.clone().invert()).setY(0).normalize();
  const spot = V3(hit.x + n.x * 2.3, 0, hit.z + n.z * 2.3 + (Math.abs(n.x) > .5 ? 2.4 : 0)), kid = person("#d8232f", "#ffffff", .7), size = kid.userData.k;
  const b = ball(LIFE, "#ffffff", 0, 0, 0, .34); for (let i = 0; i < 5; i++) ball(b, "#1d212b", Math.cos(i * 1.26) * .8, Math.sin(i * 2.1) * .6, Math.sin(i * 1.26) * .8, .3);
  kid.position.copy(spot); const rest = spot.clone().addScaledVector(n, -.6).setY(.34), fx = puffs(); let smashed = false, who = null;
  const run = route([[spot.x, spot.z], [spot.x + n.x * 1.5, spot.z + n.z * 1.5], [spot.x + n.x * 1.5 - n.z * 3, spot.z + n.z * 1.5 + n.x * 3]]);
  return (t, dt) => {
   const [i, s, k] = part(t, [3, .9, 1.8, 2.2]);
   if (i === 0) { kid.rotation.y = heading(-n.x, -n.z); const touch = (s % 1); b.position.copy(rest); b.position.y = .34 + Math.abs(Math.sin(touch * Math.PI)) * 1.3; kid.userData.legs[1].rotation.z = touch < .15 || touch > .85 ? .9 : 0; kid.scale.setScalar(size * Math.max(.001, smooth(s))); }
   else if (i === 1) { kid.userData.legs[1].rotation.z = 1.4 * Math.sin(Math.min(1, k * 3) * Math.PI); b.position.copy(rest).lerp(hit, k); b.position.y += Math.sin(k * Math.PI) * 1.2; }
   else if (i === 2) { if (!smashed) { smashed = true; fx.add(emote("CRASH!", "#ff5c5c", 1.4), hit.clone().add(V3(0, 1, 0)), .4, 1.4); for (let j = 0; j < 10; j++) fx.add(spark(V3(0, 0, 0), "#dff4ff", .07), hit.clone().add(V3(between(-.6, .6), between(-.5, .5), between(-.3, .3))), between(-1.4, .6), .9); }
     b.position.copy(hit).addScaledVector(n, Math.min(2.4, s * 2)); b.position.y = Math.max(.34, hit.y - s * s * 2.5); if (s > .8 && !who) who = figure(p); if (who) { who.userData.arm.visible = true; who.userData.arm.rotation.z = Math.sin(t * 16) * .5; } }
   else { const dd = Math.min(run.len, s * 4); tread(kid, run, dd); kid.scale.setScalar(size * Math.max(.001, smooth((run.len - dd) / 1.2))); if (who) who.userData.arm.rotation.z = Math.sin(t * 16) * .5; b.scale.setScalar(.34 * Math.max(.001, 1 - smooth((s - 1) / 1))); }
   fx.step(dt); if (i > 3) { gone(kid); gone(b); if (who) gone(who); fx.clear(); return false; } return true; }; } },
};
