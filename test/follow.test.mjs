// Tests for the follow camera (src/follow.js).
//
// The faults: the camera stayed put while its target moved, so a satellite that
// passed behind the Earth was hidden by it; and the zoom limit was measured from
// the satellite, so the camera could end up inside the globe. The assertions are
// therefore about what is on screen — is the sight line clear, is the camera
// outside — checked with a ray/sphere test written independently of the module.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createFollowCamera, rotateBetween, angleBetween, limitAngle, maxZenithAngle,
  keepOutsideEarth, MIN_CAMERA_RADIUS,
} from '../src/follow.js';
import { EARTH_RADIUS, ZOOM_MIN_RADII, ZOOM_MAX_RADII, DEG2RAD } from '../src/constants.js';

const V = (x, y, z) => ({ x, y, z });
const len = (v) => Math.hypot(v.x, v.y, v.z);
const sub = (a, b) => V(a.x - b.x, a.y - b.y, a.z - b.z);
const dot = (a, b) => a.x * b.x + a.y * b.y + a.z * b.z;
const near = (a, b, eps = 1e-6) => assert.ok(len(sub(a, b)) < eps, `${JSON.stringify(a)} != ${JSON.stringify(b)}`);

const LEO = EARTH_RADIUS * 1.066;
const GEO = EARTH_RADIUS * 6.62;

// Position on a circular orbit, `deg` round from the ascending node.
function orbit(radius, incDeg, deg) {
  const a = deg * DEG2RAD;
  const i = incDeg * DEG2RAD;
  return V(radius * Math.cos(a), radius * Math.sin(a) * Math.sin(i), -radius * Math.sin(a) * Math.cos(i));
}

// Closest the segment from a to b comes to the Earth's centre.
function closestApproach(a, b) {
  const d = sub(b, a);
  const t = Math.min(1, Math.max(0, -dot(a, d) / dot(d, d)));
  return len(V(a.x + d.x * t, a.y + d.y * t, a.z + d.z * t));
}

// What OrbitControls.update() does to the camera, less the damping: apply the
// zoom and hold the distance from the target within the limits.
function controlsUpdate(target, camera, scale = 1) {
  const o = sub(camera, target);
  const d = len(o);
  const k = Math.min(EARTH_RADIUS * ZOOM_MAX_RADII, Math.max(EARTH_RADIUS * ZOOM_MIN_RADII, d * scale)) / d;
  camera.x = target.x + o.x * k; camera.y = target.y + o.y * k; camera.z = target.z + o.z * k;
}

function frame(follow, sat, target, camera, { scale, drag } = {}) {
  follow.track(7, sat, target, camera);
  if (drag) drag(target, camera);
  controlsUpdate(target, camera, scale);
  follow.constrain(target, camera);
}

function settled(sat, camera) {
  const follow = createFollowCamera();
  const target = V(0, 0, 0);
  for (let i = 0; i < 300; i++) frame(follow, sat, target, camera);
  return { follow, target, camera };
}

test('rotateBetween turns one direction into the other and keeps lengths', () => {
  const from = V(1, 2, 3);
  for (const to of [V(1, 2, 3.0001), V(-3, 1, 2), V(-1, -2, -3), V(0, -5, 0)]) {
    const v = rotateBetween(V(2, 4, 6), from, to);
    assert.ok(angleBetween(v, to) < 1e-6);
    assert.ok(Math.abs(len(v) - len(V(2, 4, 6))) < 1e-9);
    const w = V(-4, 0.5, 1);
    const before = angleBetween(w, from);
    assert.ok(Math.abs(angleBetween(rotateBetween(w, from, to), to) - before) < 1e-6);
  }
  near(rotateBetween(V(0, 1, 0), V(0, 1, 0), V(0, -1, 0)), V(0, -1, 0));
});

test('nearly opposite directions still turn about their own axis', () => {
  // Both directions are in the XZ plane, so the turn is about Y and must leave
  // the Y part of an off-axis offset alone, however close to opposite they are.
  for (const deg of [179, 179.9, 179.95, 179.9999, 179.9999999]) {
    const a = deg * DEG2RAD;
    const to = V(Math.cos(a), 0, Math.sin(a));
    const v = rotateBetween(V(2, 1, 0), V(1, 0, 0), to);
    near(v, V(2 * to.x, 1, 2 * to.z), 1e-6);
  }
});

test('limitAngle leaves allowed vectors alone and handles the exact opposite', () => {
  const v = V(1, 1, 0);
  assert.equal(limitAngle(v, V(1, 0, 0), 60 * DEG2RAD), false);
  near(v, V(1, 1, 0), 1e-12);
  for (const axis of [V(1, 0, 0), V(0, 3, 0), V(1, 2, -2)]) {
    const o = V(-2 * axis.x, -2 * axis.y, -2 * axis.z);
    assert.equal(limitAngle(o, axis, 90 * DEG2RAD), true);
    assert.ok(Math.abs(angleBetween(o, axis) - Math.PI / 2) < 1e-6);
    assert.ok(Math.abs(len(o) - 2 * len(axis)) < 1e-9);
  }
});

test('the zenith limit keeps the sight line clear and the camera out, at any zoom', () => {
  for (const r of [1.03, 1.066, 1.08, 1.2, 2, 4.2, 6.62, 20]) {
    const sat = V(EARTH_RADIUS * r, 0, 0);
    const limit = maxZenithAngle(EARTH_RADIUS * r);
    for (let d = ZOOM_MIN_RADII; d <= ZOOM_MAX_RADII; d += 0.1) {
      const camera = V(sat.x + Math.cos(limit) * d * EARTH_RADIUS, Math.sin(limit) * d * EARTH_RADIUS, 0);
      assert.ok(len(camera) >= MIN_CAMERA_RADIUS - 1e-6, `inside at ${r} radii, zoom ${d}`);
      assert.ok(closestApproach(camera, sat) > EARTH_RADIUS, `hidden at ${r} radii, zoom ${d}`);
    }
  }
});

test('the satellite stays centred and visible for a whole orbit, at every speed', () => {
  for (const [radius, inc] of [[LEO, 51.6], [LEO, 97.6], [LEO, 90], [GEO, 0.1]]) {
    // Degrees per frame. The largest is a low orbit at 1500x on a slow worker.
    for (const step of [0.01, 0.07, 0.35, 5]) {
      const start = orbit(radius, inc, 0);
      const { follow, target, camera } = settled(start, V(start.x * 3, start.y, start.z + 9));
      const distance = len(sub(camera, target));
      for (let deg = 0; deg <= 360; deg += step) {
        const sat = orbit(radius, inc, deg);
        frame(follow, sat, target, camera);
        near(target, sat, 1e-3);
        assert.ok(closestApproach(camera, sat) > EARTH_RADIUS, `hidden at ${deg}`);
      }
      assert.ok(Math.abs(len(sub(camera, target)) - distance) < 1e-3, 'zoom drifted');
    }
  }
});

test('a time skip keeps the satellite centred on the very next frame', () => {
  for (const deg of [30, 120, 180, 232, 359]) {
    const { follow, target, camera } = settled(orbit(LEO, 51.6, 0), V(20, 8, 5));
    const angle = angleBetween(sub(camera, target), target);
    const sat = orbit(LEO, 51.6, deg);
    frame(follow, sat, target, camera);
    near(target, sat, 1e-3);
    assert.ok(Math.abs(angleBetween(sub(camera, target), sat) - angle) < 1e-3, 'view angle changed');
  }
});

test('following a satellite on the far side brings the camera round, outside the globe', () => {
  for (const radius of [LEO, GEO]) {
    for (const dist of [ZOOM_MIN_RADII, 3.5, ZOOM_MAX_RADII]) {
      const sat = V(-radius, 0, 0);
      const target = V(0, 0, 0);
      const camera = V(EARTH_RADIUS * dist, 0, 0); // exactly opposite
      const follow = createFollowCamera();
      let previous = V(camera.x, camera.y, camera.z);
      for (let i = 0; i < 300; i++) {
        frame(follow, sat, target, camera);
        assert.ok(len(camera) >= MIN_CAMERA_RADIUS - 1e-6, `inside on frame ${i}`);
        if (i > 0) assert.ok(angleBetween(previous, camera) < 20 * DEG2RAD, `jumped on frame ${i}`);
        previous = V(camera.x, camera.y, camera.z);
      }
      near(target, sat, 1e-3);
      assert.ok(closestApproach(camera, sat) > EARTH_RADIUS);
    }
  }
});

test('switching from a low to a high satellite ends above it, not looking out into space', () => {
  const { follow, target, camera } = settled(V(LEO, 0, 0), V(LEO + 15, 0, 0));
  // Selecting from search first puts the camera over the new satellite, which
  // for a geostationary one is between it and the Earth.
  const sat = orbit(GEO, 0, 100);
  const k = len(camera) / GEO;
  camera.x = sat.x * k; camera.y = sat.y * k; camera.z = sat.z * k;
  for (let i = 0; i < 300; i++) {
    follow.track(8, sat, target, camera);
    controlsUpdate(target, camera);
    follow.constrain(target, camera);
    assert.ok(len(camera) >= MIN_CAMERA_RADIUS - 1e-6);
  }
  near(target, sat, 1e-3);
  assert.ok(angleBetween(sub(camera, sat), sat) < 46 * DEG2RAD);
});

test('no drag or zoom can hide the satellite or put the camera in the globe', () => {
  for (const radius of [LEO, GEO]) {
    const { follow, target, camera } = settled(V(radius, 0, 0), V(radius + 10, 4, 0));
    for (let i = 0; i < 2000; i++) {
      frame(follow, V(radius, 0, 0), target, camera, {
        scale: 1 + 0.3 * Math.sin(i / 40),
        drag: (t, c) => {
          const o = rotateBetween(sub(c, t), V(1, 0, 0), V(1, 0.1 * Math.sin(i / 90), 0.13));
          c.x = t.x + o.x; c.y = t.y + o.y; c.z = t.z + o.z;
        },
      });
      assert.ok(len(camera) >= MIN_CAMERA_RADIUS - 1e-6, `inside on step ${i}`);
      assert.ok(closestApproach(camera, V(radius, 0, 0)) > EARTH_RADIUS, `hidden on step ${i}`);
    }
  }
});

test('the user\'s own angle and distance are kept while the satellite moves', () => {
  const { follow, target, camera } = settled(orbit(LEO, 51.6, 0), V(20, 0, 0));
  frame(follow, orbit(LEO, 51.6, 0), target, camera, {
    scale: 0.8,
    drag: (t, c) => {
      const o = rotateBetween(sub(c, t), V(1, 0, 0), V(1, 0.7, 0));
      c.x = t.x + o.x; c.y = t.y + o.y; c.z = t.z + o.z;
    },
  });
  const angle = angleBetween(sub(camera, target), target);
  const distance = len(sub(camera, target));
  assert.ok(angle > 30 * DEG2RAD);
  for (let deg = 0; deg <= 360; deg++) frame(follow, orbit(LEO, 51.6, deg), target, camera);
  assert.ok(Math.abs(angleBetween(sub(camera, target), target) - angle) < 1e-3);
  assert.ok(Math.abs(len(sub(camera, target)) - distance) < 1e-3);
});

test('not following leaves the camera alone unless it is inside the limit', () => {
  const follow = createFollowCamera();
  for (const r of [ZOOM_MIN_RADII, 3, ZOOM_MAX_RADII]) {
    const camera = V(0, EARTH_RADIUS * r, 0);
    assert.equal(follow.constrain(V(0, 0, 0), camera), false);
    assert.deepEqual(camera, V(0, EARTH_RADIUS * r, 0));
  }
  const inside = V(0, 0, 2);
  assert.equal(keepOutsideEarth(inside), true);
  near(inside, V(0, 0, MIN_CAMERA_RADIUS));
  const centre = V(0, 0, 0);
  keepOutsideEarth(centre);
  assert.ok(len(centre) >= MIN_CAMERA_RADIUS - 1e-9);
});

test('a satellite with no position yet is not followed', () => {
  // The buffer is all zeroes between a catalogue load and the first propagation.
  const follow = createFollowCamera();
  const target = V(1, 0, 0);
  const camera = V(20, 0, 0);
  assert.equal(follow.track(0, V(0, 0, 0), target, camera), false);
  assert.equal(follow.track(0, V(NaN, NaN, NaN), target, camera), false);
  near(target, V(1, 0, 0));
  near(camera, V(20, 0, 0));
});
