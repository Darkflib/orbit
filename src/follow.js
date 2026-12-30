// ---------------------------------------------------------------------------
// Follow camera: keeps the selected satellite centred, on the near side of the
// Earth, and the camera out of the globe.
//
// OrbitControls still owns drag, zoom and damping. This sits either side of its
// update(): track() moves the target and carries the camera round with the
// satellite, and constrain() then vetoes anything the user's drag or zoom did
// that would hide the satellite or enter the Earth.
//
// Vectors are anything with x/y/z, written in place, so three.js vectors can be
// passed straight in while the maths stays testable without three.js and the
// render loop allocates nothing.
// ---------------------------------------------------------------------------
import { EARTH_RADIUS, ZOOM_MIN_RADII, DEG2RAD } from './constants.js';

// The camera's closest approach to the Earth's centre.
export const MIN_CAMERA_RADIUS = EARTH_RADIUS * ZOOM_MIN_RADII;

// Share of the remaining distance the target closes each frame.
const TARGET_EASE = 0.08;

// A camera that starts below the satellite's horizon is brought round to this
// angle from its zenith. From down there the Earth is in the way, or, for a high
// satellite, behind the camera. Dragging down there afterwards is still allowed,
// as far as maxZenithAngle().
const ACQUIRE_ABOVE = 90 * DEG2RAD;
const ACQUIRE_ANGLE = 45 * DEG2RAD;
const ACQUIRE_EASE = 0.08;
const ACQUIRE_MAX_STEP = 4 * DEG2RAD;   // per frame, so it does not start with a lurch
const ACQUIRE_DONE = 0.5 * DEG2RAD;
const ARRIVED = EARTH_RADIUS * 0.01;

const length = (v) => Math.hypot(v.x, v.y, v.z);

// Any unit vector perpendicular to the unit vector (x, y, z).
function perpendicular(x, y, z) {
  const n = Math.abs(y) < 0.9 ? Math.hypot(z, x) : Math.hypot(z, y);
  return Math.abs(y) < 0.9
    ? { x: z / n, y: 0, z: -x / n }
    : { x: 0, y: z / n, z: -y / n };
}

// Rotate `v` by the shortest rotation that takes direction `from` to `to`.
export function rotateBetween(v, from, to) {
  const lf = length(from);
  const lt = length(to);
  const fx = from.x / lf, fy = from.y / lf, fz = from.z / lf;
  const tx = to.x / lt, ty = to.y / lt, tz = to.z / lt;
  const c = fx * tx + fy * ty + fz * tz;

  // The axis is the cross product, whose length is the sine of the angle. It
  // only vanishes when the directions are the same, where any axis will do, or
  // exactly opposite, where every perpendicular axis is equally short.
  let ax = fy * tz - fz * ty, ay = fz * tx - fx * tz, az = fx * ty - fy * tx;
  const s = Math.hypot(ax, ay, az);
  if (s > 1e-12) {
    ax /= s; ay /= s; az /= s;
  } else {
    ({ x: ax, y: ay, z: az } = perpendicular(fx, fy, fz));
  }

  // Rodrigues' rotation formula.
  const { x, y, z } = v;
  const k = (ax * x + ay * y + az * z) * (1 - c);
  v.x = x * c + (ay * z - az * y) * s + ax * k;
  v.y = y * c + (az * x - ax * z) * s + ay * k;
  v.z = z * c + (ax * y - ay * x) * s + az * k;
  return v;
}

// Angle between two vectors. atan2 rather than acos, which loses precision near
// 0 and 180 degrees.
export function angleBetween(a, b) {
  const cross = Math.hypot(a.y * b.z - a.z * b.y, a.z * b.x - a.x * b.z, a.x * b.y - a.y * b.x);
  return Math.atan2(cross, a.x * b.x + a.y * b.y + a.z * b.z);
}

// Swing `v` towards `axis` until it is at most `maxAngle` away, keeping its
// length. Returns true if it moved.
export function limitAngle(v, axis, maxAngle) {
  if (angleBetween(v, axis) <= maxAngle + 1e-9) return false;
  const len = length(v);
  const la = length(axis);
  const ux = axis.x / la, uy = axis.y / la, uz = axis.z / la;
  const along = v.x * ux + v.y * uy + v.z * uz;
  let px = v.x - along * ux, py = v.y - along * uy, pz = v.z - along * uz;
  const lp = Math.hypot(px, py, pz);
  if (lp > len * 1e-6) {
    px /= lp; py /= lp; pz /= lp;
  } else {
    ({ x: px, y: py, z: pz } = perpendicular(ux, uy, uz));
  }
  const c = len * Math.cos(maxAngle);
  const s = len * Math.sin(maxAngle);
  v.x = ux * c + px * s; v.y = uy * c + py * s; v.z = uz * c + pz * s;
  return true;
}

// How far from the satellite's zenith the camera may sit. Beyond this the sight
// line dips below the minimum camera radius: at any zoom the camera could be
// inside that shell, and soon after the Earth hides the satellite.
//
// A low satellite is itself inside the shell (the ISS is at 1.07 radii), which
// is where the 90 degree floor comes from. From there the camera clears the
// shell because OrbitControls keeps it at least MIN_CAMERA_RADIUS away.
export function maxZenithAngle(satRadius) {
  return Math.PI - Math.asin(Math.min(1, MIN_CAMERA_RADIUS / satRadius));
}

// Move `camera` out along its own radius if it is closer than allowed. The
// tolerance keeps an unfollowed camera parked at the zoom limit untouched.
export function keepOutsideEarth(camera, minRadius = MIN_CAMERA_RADIUS) {
  const r = length(camera);
  if (r >= minRadius - 1e-6) return false;
  if (r < 1e-6) {
    camera.x = 0; camera.y = 0; camera.z = minRadius;
    return true;
  }
  const k = minRadius / r;
  camera.x *= k; camera.y *= k; camera.z *= k;
  return true;
}

export function createFollowCamera() {
  let id = null;           // satellite being followed; null when not following
  let acquiring = false;   // bringing the camera above the satellite
  let excess = 0;          // angle still to lose while acquiring
  const sat = { x: 0, y: 0, z: 0 };     // its position last frame
  const offset = { x: 0, y: 0, z: 0 };  // scratch: camera relative to target

  function setOffset(camera, target) {
    offset.x = camera.x - target.x;
    offset.y = camera.y - target.y;
    offset.z = camera.z - target.z;
  }

  function placeCamera(camera, target) {
    camera.x = target.x + offset.x;
    camera.y = target.y + offset.y;
    camera.z = target.z + offset.z;
  }

  function release() {
    id = null;
    acquiring = false;
  }

  // Call before controls.update(). Returns false, having released, if the
  // satellite has no usable position: the buffer is zeroed until the first
  // propagation after a load.
  function track(satId, pos, target, camera) {
    if (!(length(pos) > EARTH_RADIUS * 0.5)) {
      release();
      return false;
    }

    if (satId !== id) {
      id = satId;
      setOffset(camera, pos);
      acquiring = angleBetween(offset, pos) > ACQUIRE_ABOVE;
      setOffset(camera, target);
      excess = acquiring ? Math.max(0, angleBetween(offset, pos) - ACQUIRE_ANGLE) : 0;
    } else {
      // Move the target by what the satellite moved, and turn the camera's
      // offset by the same angle about the Earth's centre. The view relative to
      // the satellite is unchanged however far it went, so a time skip needs no
      // special case and the user's own angle and zoom survive.
      setOffset(camera, target);
      rotateBetween(offset, sat, pos);
      target.x += pos.x - sat.x;
      target.y += pos.y - sat.y;
      target.z += pos.z - sat.z;
      placeCamera(camera, target);
    }
    sat.x = pos.x; sat.y = pos.y; sat.z = pos.z;

    // Close what is left: all of it on the first frames, then only panning.
    target.x += (pos.x - target.x) * TARGET_EASE;
    target.y += (pos.y - target.y) * TARGET_EASE;
    target.z += (pos.z - target.z) * TARGET_EASE;
    return true;
  }

  // Call after controls.update(), following or not. Returns true if the camera
  // moved, in which case it needs to be pointed at the target again.
  function constrain(target, camera) {
    let moved = false;
    if (id !== null) {
      let limit = maxZenithAngle(length(sat));
      if (acquiring) {
        excess -= Math.min(excess * ACQUIRE_EASE, ACQUIRE_MAX_STEP);
        limit = ACQUIRE_ANGLE + excess;
        // The angle is taken about the target, so it means nothing until the
        // target has reached the satellite.
        const away = Math.hypot(target.x - sat.x, target.y - sat.y, target.z - sat.z);
        if (excess < ACQUIRE_DONE && away < ARRIVED) acquiring = false;
      }
      setOffset(camera, target);
      if (limitAngle(offset, sat, limit)) {
        placeCamera(camera, target);
        moved = true;
      }
    }
    return keepOutsideEarth(camera) || moved;
  }

  return { track, constrain, release };
}
