import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { mulberry32, type Rng } from '../core/rng';
import type { Incident, IncidentKind, Simulation } from '../sim';
import type { Trip } from '../demand/trips';
import { DEPART_FRAC, type Vehicle } from '../traffic/traffic';
import type { EmergencyKind } from '../traffic/vehicleTypes';
import { JUNCTION_RADIUS, LANE_OFFSET } from '../traffic/geometry';
import { nearestJunction } from '../network/grid';
import type { BlockPlan, Rect as CityRect, Site } from '../city/sites';
import type { Light } from '../traffic/signals';
import type { Zone, ZoneType } from '../demand/zones';
import { hourOf } from '../core/time';
import { StreetLife, type WalkRing, type ParkSpot } from './streetLife';
import { BASE_FOG, Sky, Terrain } from './environment';
import { Birds, buildTrees, Clouds, wind, type Trees, type TreeSpot } from './nature';
import type { Weather } from '../traffic/traffic';
import { PropInstances, StaticBatch } from './batch';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { vehicleGeometry, vehiclePaint, type VehicleLights } from './vehicles';
import { loadKenneyKit, type KenneyKit, type KenneyVehicle, type PropName } from './kenney';
import { Effects } from './effects';
import { buildKitBuildings, loadCityKit, type BuildingKind, type BuildingSlot, type CityKit, type KitBuildings } from './cityKit';
import { fillBlock, type FillItem } from './fill';
import { isEmergency, VEHICLE_KINDS, type VehicleKind } from '../traffic/vehicleTypes';

// Zone identity colours (validated categorical slots 1-3 on the dark surface).
// Parks are shown by their trees, not by colour.
export const ZONE_HEX: Record<ZoneType, number> = {
  residential: 0x3987e5,
  commercial: 0xd95926,
  industrial: 0x199e70,
  park: 0x2e5c3a,
};

const WORLD_PER_M = 0.14; // 100 m block spacing -> 14 world units, as in the prototype
const BLOCK_INSET = 1.4;
const CAR_LOD = 45; // world units (~320 m): Kit car models within this of the camera, classic bodies beyond
const WHEEL_NEAR = 45; // world units (~320 m): model wheels are drawn only for cars this close to the camera
// Sharp (high-DPI) screens draw at most 1.5 pixels per CSS pixel, not 2: a little softer, but
// about half the pixels to shade on a MacBook-class display.
const MAX_PIXEL_RATIO = 1.5;
const RAIN_BOX = 140; // world units across, round the camera's target
const RAIN_HEIGHT = 60;
// Blocks stand on the pavement: a kerbed sidewalk from the road edge (top at 0.255) to the block,
// its top PAVE_TOP up. Everything in a block is drawn PAVE_LIFT higher than it was on the ground.
const PAVE_LIFT = 0.25;
const PAVE_TOP = PAVE_LIFT + 0.02;
const ROAD_HALF = { local: 0.65, arterial: 0.8 };
const MAX_CARS = 4000;
const BEACON_NEAR = 40; // world units: siren beacons show beyond this distance from the camera
const MAX_BOID_VERTS = 24000; // boids debug view line vertices
// Coverage map: seconds from the nearest free unit, green at or under the first stop, red at or
// over the last.
const COVERAGE_STOPS: [number, number][] = [[60, 0x2e9e5b], [180, 0xd9b23a], [360, 0xc0392b]];
const CAR_WIDTH = 2.2; // m, slightly wide so cars read at city zoom
// Mid-grey asphalt, close to the Car Kit's, so the bright models sit on the road rather than float.
const ROAD_COLORS = { local: 0x3b4047, arterial: 0x444950, slow: 0x8f6c36, jammed: 0x934234, closed: 0x6a2448 };
// Incident pins, seen from city zoom; close up the scene shows wrecks, cones or barriers.
export const INCIDENT_HEX: Record<IncidentKind, number> = { accident: 0xff4d4d, lane: 0xffa53d, closure: 0xc04a8c };
const LAMP_COLOR = 0xffc27a;
const CONGESTION_REFRESH_MS = 500;
const DEPART_S = 4; // sim s a new car takes to pull out of its lot onto the road
const PARK_SPEED = 6; // m/s driving off the road into the destination lot
const DRIVEWAY_M = 13; // how far beside the lane a car's driveway starts
const SHOULDER_M = 2; // how far a car pulls over for a siren
const INCIDENT_FADE_MS = 400; // an incident's marker grows in when placed and shrinks away when cleared
// Model vehicles (Kenney): front wheels steer up to this (rad); the body pitches this much per m/s²
// of braking or acceleration and rolls this much per m/s² of cornering, up to the caps.
const MAX_STEER = 0.55;
const PITCH_PER_ACC = 0.012;
const MAX_PITCH = 0.05;
const ROLL_PER_ACC = 0.01;
const MAX_ROLL = 0.06;
// A box whose top and bottom are the quad `q` (tl, tr, br, bl in world x/z) at heights y0, y1.
function slab(q: THREE.Vector3[], y0: number, y1: number): THREE.BufferGeometry {
  const g = new THREE.BoxGeometry(1, 1, 1);
  const pos = g.attributes.position as THREE.BufferAttribute;
  for (let i = 0; i < pos.count; i++) {
    const c = q[pos.getZ(i) < 0 ? (pos.getX(i) < 0 ? 0 : 1) : pos.getX(i) < 0 ? 3 : 2];
    pos.setXYZ(i, c.x, pos.getY(i) < 0 ? y0 : y1, c.z);
  }
  g.computeVertexNormals();
  return g;
}

// Bus line colours (line 1, 2, 3), also used by the bus list.
export const BUS_LINE_HEX = [0xf0a030, 0x2ec4b0, 0xc56ee0];

// The way a building faces its street (rotation about y; 0 faces +z, south on the map).
const FACE: Record<'n' | 's' | 'e' | 'w', number> = { n: Math.PI, s: 0, e: Math.PI / 2, w: -Math.PI / 2 };

// What a call looks like on the map (see View3D.setScenes).
export interface CallScene {
  id: number;
  kind: 'medical' | 'fire' | 'crime' | 'crash';
  site: Site;
  units: EmergencyKind[]; // units on scene
  burning: boolean; // a fire still going (fire calls until resolved)
}

export type VehicleStyle = 'models' | 'classic';
// Graphics quality: high has everything; medium drops shadows, birds and half the people; low
// also uses the simple vehicle and building models.
export type Quality = 'high' | 'medium' | 'low';

type Area = { x0: number; x1: number; z0: number; z1: number }; // world units


// A car that has arrived: drawn driving from the road into its destination lot, then gone.
interface Parking {
  trip: Trip;
  kind: VehicleKind;
  p0: THREE.Vector2; // m, where it left the road
  c: THREE.Vector2; // Bezier control point
  p2: THREE.Vector2; // the lot
  start: number; // sim s
  dur: number;
  turn: Turn; // indicator towards the lot
}

function bezier(a: THREE.Vector2, c: THREE.Vector2, b: THREE.Vector2, s: number, out: THREE.Vector2, dir: THREE.Vector2): void {
  const u = 1 - s;
  out.set(u * u * a.x + 2 * u * s * c.x + s * s * b.x, u * u * a.y + 2 * u * s * c.y + s * s * b.y);
  dir.set(2 * u * (c.x - a.x) + 2 * s * (b.x - c.x), 2 * u * (c.y - a.y) + 2 * s * (b.y - c.y));
}

const ease = (s: number) => s * s * (3 - 2 * s);
const wrapAngle = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));

const BRAKE_ON = new THREE.Color(1, 0.12, 0.06);
const BRAKE_OFF = new THREE.Color(0, 0, 0); // additive: black draws nothing
const INDICATOR_ON = new THREE.Color(1, 0.55, 0.05);
const SIREN_RED = new THREE.Color(1, 0.1, 0.08);
const SIREN_BLUE = new THREE.Color(0.15, 0.35, 1);
const INDICATE_M = 40; // start indicating this far before a turn
type Turn = 'left' | 'right' | null;
const SIGNAL = {
  red: new THREE.Color(1, 0.12, 0.08),
  redOff: new THREE.Color(0.18, 0.04, 0.03),
  yellow: new THREE.Color(1, 0.72, 0.1),
  yellowOff: new THREE.Color(0.17, 0.12, 0.03),
  green: new THREE.Color(0.2, 1, 0.45),
  greenOff: new THREE.Color(0.03, 0.14, 0.06),
};

// A signal head on one approach to a signalised junction. Its lamps show the sim's timed
// signal for that approach, the same light the cars obey.
interface Signal {
  lane: number;
  light: Light | null; // last shown, so lamps are only recoloured on a change
}
const ARC_POOL = 600;
const ARC_POINTS = 13;
const ARC_LIFE_MS = 1200;

interface Arc {
  rgb: [number, number, number];
  born: number;
}

const SEGS_PER_ARC = ARC_POINTS - 1;
const VERTS_PER_ARC = SEGS_PER_ARC * 2;

// Facade texture: TILES x TILES windows, some lit. The colour map is white wall with
// glass panes (tinted by each building's vertex colour); the glow map lights the lit ones.
const TILES = 8;
const BAY = 0.42; // world units per window bay (~3 m)
const FLOOR = 0.42; // world units per storey (~3 m)

function windowTextures(maxAnisotropy: number): { map: THREE.CanvasTexture; glow: THREE.CanvasTexture } {
  const px = 32;
  const make = () => {
    const c = document.createElement('canvas');
    c.width = c.height = TILES * px;
    return c;
  };
  const mapCanvas = make();
  const glowCanvas = make();
  const m = mapCanvas.getContext('2d')!;
  const g = glowCanvas.getContext('2d')!;
  m.fillStyle = '#ffffff';
  m.fillRect(0, 0, mapCanvas.width, mapCanvas.height);
  g.fillStyle = '#000000';
  g.fillRect(0, 0, glowCanvas.width, glowCanvas.height);
  const rng = mulberry32(99);
  for (let i = 0; i < TILES; i++) {
    for (let j = 0; j < TILES; j++) {
      const x = i * px + 6;
      const y = j * px + 8;
      const w = px - 12;
      const h = px - 14;
      const lit = rng() < 0.2;
      m.fillStyle = lit ? '#ffe2b0' : '#2f3a48';
      m.fillRect(x, y, w, h);
      m.fillStyle = 'rgba(255,255,255,0.12)'; // sky reflection on the upper pane
      if (!lit) m.fillRect(x, y, w, h * 0.35);
      if (lit) {
        g.fillStyle = rng() < 0.5 ? '#ffc070' : '#a87848';
        g.fillRect(x, y, w, h);
      }
    }
  }
  const tex = (c: HTMLCanvasElement) => {
    const t = new THREE.CanvasTexture(c);
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = maxAnisotropy;
    return t;
  };
  return { map: tex(mapCanvas), glow: tex(glowCanvas) };
}

// Soft white-to-black radial gradient, for additive glows on the road.
function radialGlow(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d')!;
  const grad = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  grad.addColorStop(0, '#ffffff');
  grad.addColorStop(0.5, '#555555');
  grad.addColorStop(1, '#000000');
  g.fillStyle = grad;
  g.fillRect(0, 0, 64, 64);
  return new THREE.CanvasTexture(c);
}

// Box whose side UVs are scaled to its real size, so every building gets the same
// window size and floor height. A random offset keeps neighbours from looking identical.
function facadeBox(w: number, h: number, d: number, rng: Rng): THREE.BoxGeometry {
  const geo = new THREE.BoxGeometry(w, h, d);
  const uv = geo.attributes.uv as THREE.BufferAttribute;
  const offU = Math.floor(rng() * TILES) / TILES;
  const offV = Math.floor(rng() * TILES) / TILES;
  // Face order is +x, -x, +y, -y, +z, -z with 4 vertices each; the x faces span depth.
  const faceWidth = [d, d, w, w, w, w];
  for (let f = 0; f < 6; f++) {
    for (let k = 0; k < 4; k++) {
      const v = f * 4 + k;
      uv.setXY(v, offU + (uv.getX(v) * faceWidth[f]) / (BAY * TILES), offV + (uv.getY(v) * h) / (FLOOR * TILES));
    }
  }
  return geo;
}

// Three.js view of the sim, styled after prototypes/dispatch_3d.html.
// Reads sim state only; never mutates it.
export class View3D {
  readonly renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera(48, 1, 0.5, 4000);
  private controls: OrbitControls;
  private arcs: Arc[] = [];
  private nextArc = 0;
  private arcLines!: THREE.LineSegments;
  private parking: Parking[] = [];
  private lastVehicles = new Set<Vehicle>();
  private bp = new THREE.Vector2();
  private bd = new THREE.Vector2();
  private fleet = new Map<
    VehicleKind,
    {
      body: THREE.InstancedMesh; // near the camera: the Kit model (or the classic one on Graphics low)
      far: THREE.InstancedMesh; // further away: the classic body, a third of the triangles
      nn: number; // cars in `body`
      nf: number; // cars in `far`
      lights: THREE.InstancedMesh;
      brake: THREE.InstancedMesh;
      left: THREE.InstancedMesh;
      right: THREE.InstancedMesh;
      sirens: [THREE.InstancedMesh, THREE.InstancedMesh] | null;
      n: number;
      classic: { body: THREE.BufferGeometry; sirens: [THREE.BufferGeometry, THREE.BufferGeometry] | null; lamps: VehicleLights };
      // With the Kenney models: wheels drawn separately, left and right.
      wheels: { left: THREE.InstancedMesh; right: THREE.InstancedMesh; nl: number; nr: number } | null;
    }
  >();
  private kit: KenneyKit | null = null;
  private bodyMat!: THREE.MeshStandardMaterial;
  vehicleStyle: VehicleStyle = 'models';
  // Per trip, for model animation: last heading, wheel spin and steer, body pitch and roll.
  private motion = new Map<number, { h: number; t: number; spin: number; steer: number; pitch: number; roll: number; seen: number }>();
  private motionFrame = 0;
  private wheelMatrix = new THREE.Matrix4();
  private baseMatrix = new THREE.Matrix4();
  private partMatrix = new THREE.Matrix4();
  private blinkOn = false;
  private brakeMat = new THREE.MeshBasicMaterial({ transparent: true, blending: THREE.AdditiveBlending, depthWrite: false });
  private signals: Signal[] = [];
  private signalLamps: { mesh: THREE.InstancedMesh; at: number }[] = []; // three per signal: red, yellow, green
  private tags!: { start: HTMLDivElement; end: HTMLDivElement; car: HTMLDivElement };
  private pinNodes: [number | null, number | null] = [null, null];
  private tagV = new THREE.Vector3();
  private streets: { links: number[]; arterial: boolean; firstVertex: number; vertexCount: number }[] = [];
  private roads!: THREE.Mesh;
  private flat = new StaticBatch(); // plates, intersections: receive shadows only
  private solid = new StaticBatch(); // roofs, stacks, trees: cast and receive
  private facades = new StaticBatch(); // building walls with windows
  // Houses, apartments, towers and warehouses: drawn here in the classic style, and as slots for
  // the City Kit models that replace them when the kits have loaded (Graphics high).
  private rSolid = new StaticBatch();
  private rFacades = new StaticBatch();
  private replaceable: THREE.Mesh[] = [];
  private kitSlots = new Map<number, BuildingSlot[]>(); // by block
  private curSlots: BuildingSlot[] | null = null;
  private cityKit: CityKit | null = null;
  private kitBuildings: KitBuildings | null = null;
  private kitDirty = true;
  private lastCongestion = -Infinity;
  private tmp = new THREE.Object3D();
  private tmpColor = new THREE.Color();
  private routeHighlight: THREE.LineSegments | null = null;
  private emergencyRouteHighlight!: THREE.LineSegments;
  private emergencyRoute: number[] | null = null;
  private emergencyRouteKey = '';
  private sirenMesh!: THREE.InstancedMesh;
  private sirenCount = 0;
  private proofCar: THREE.Group | null = null; // highlight on the road under the probe or proof vehicle
  private highlightKey = '';
  private sky!: Sky;
  private facadeMat!: THREE.MeshStandardMaterial;
  private lampHeadMat = new THREE.MeshBasicMaterial({ vertexColors: true });
  private lampPoolMat!: THREE.MeshBasicMaterial;
  private lampPools!: THREE.Group;
  private carLightMat = new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false });
  private carLights: THREE.InstancedMesh[] = [];
  private probePins: THREE.Mesh[] = [];
  private followTrip: number | null = null;
  private followVeh: Vehicle | null = null;
  private followSeen = false;
  // Chase camera: sits behind the followed car and turns with it. Dragging looks around;
  // after letting go the view swings back to face forward.
  private chase = { heading: 0, look: 0, pitch: 1.05, dist: 16, dragging: false, released: 0, frame: 0 };
  private raycaster = new THREE.Raycaster();
  private incidentGroup = new THREE.Group();
  private incidentMarkers = new Map<number, { g: THREE.Group; born: number; gone: number }>(); // by incident id, real ms
  readonly effects: Effects;
  private lanePreview: THREE.Mesh | null = null;
  private siteHighlight: THREE.Mesh | null = null;
  private sirenPhase = -1; // which siren lamps are lit this frame: 0 red, 1 blue, -1 neither
  private taken: Area[] = []; // what the block being drawn already covers, for the fill pass
  // Where each block's buildings and each site's entrance sit in the merged city meshes, so a
  // moved station can be redrawn without rebuilding the city (see redrawSites).
  private flatMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.95 });
  private solidMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.75 });
  private flatMesh!: THREE.Mesh;
  private solidMesh!: THREE.Mesh;
  private facadesMesh!: THREE.Mesh;
  private rSolidMesh!: THREE.Mesh;
  private rFacadesMesh!: THREE.Mesh;
  private blockRanges = new Map<number, [number, number][]>();
  private siteRanges = new Map<number, [number, number][]>();
  private redrawn = new Map<string, THREE.Mesh[]>(); // replacement meshes, by block or site
  private ground = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  onFollowEnd: ((tripId: number) => void) | null = null; // the followed vehicle reached its destination
  showDesireLines = true;
  private followLabel = 'PROBE';
  // Boids debug view: each unit's yield reach along its route, the junctions held for it, and
  // each yielding car's steering arrow (amber pulling over, green merging back).
  showBoids = false;
  // Trees by block (-1 superblocks, -2 elsewhere, -3 along the streets), birds and clouds.
  private treeSpots = new Map<number, TreeSpot[]>([[-2, []]]);
  private curTrees: TreeSpot[] | null = null;
  private trees: Trees | null = null;
  private birds!: Birds;
  private clouds!: Clouds;
  private lastNatureMs = performance.now();
  private cloudLight = new THREE.Color();
  private scenes = new Map<string, { key: string; g: THREE.Group }>();
  private rain: THREE.LineSegments | null = null;
  private rainVel = new Float32Array(0);
  private lastRainMs = performance.now();
  private busOverlay: THREE.Group | null = null;
  private busPins: THREE.InstancedMesh | null = null;
  private boidsLines!: THREE.LineSegments;
  // Coverage map: a translucent sheet over the city through every junction, coloured by the
  // seconds from the nearest free unit to it (built on first use).
  private coverageMesh: THREE.Mesh | null = null;
  // People on the pavements and parked cars (visual only): walks round the blocks, and parking
  // spaces by block (-1 superblocks) so a redrawn block can replace its own.
  private walkRings: WalkRing[] = [];
  private parkSpots = new Map<number, ParkSpot[]>();
  private curSpots: ParkSpot[] | null = null;
  private life: StreetLife | null = null;
  quality: Quality = 'high';
  // Buildings that burned: how dark they are now (0 untouched, 1 fully charred), by building.
  private charred = new Map<string, { x: number; z: number; w: number; h: number; amount: number; shell: THREE.Mesh | null }>();

  constructor(
    private container: HTMLElement,
    private sim: Simulation,
  ) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, MAX_PIXEL_RATIO));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    container.appendChild(this.renderer.domElement);

    this.scene.fog = new THREE.FogExp2(0x0b1424, BASE_FOG);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.target.set(0, 0, 0);
    this.controls.enableDamping = true;
    this.controls.minDistance = 12;
    this.controls.maxDistance = 700;
    this.controls.minPolarAngle = 0.25;
    this.controls.maxPolarAngle = 1.45;
    this.controls.addEventListener('start', () => {
      this.chase.dragging = true;
    });
    this.controls.addEventListener('end', () => {
      this.chase.dragging = false;
      this.chase.released = performance.now();
      if (this.followSeen) {
        // Keep the zoom, tilt and look direction the user dragged to, relative to the car.
        const s = new THREE.Spherical().setFromVector3(this.camera.position.clone().sub(this.controls.target));
        this.chase.look = wrapAngle(s.theta - this.chase.heading);
        this.chase.pitch = s.phi;
        this.chase.dist = s.radius;
      }
    });
    const r = 0.6 * Math.max(sim.grid.width, sim.grid.height) * WORLD_PER_M + 10;
    const theta = Math.PI * 0.28;
    const phi = 1.12;
    this.camera.position.set(r * Math.sin(phi) * Math.cos(theta), r * Math.cos(phi), r * Math.sin(phi) * Math.sin(theta));

    const hx = (sim.grid.width * WORLD_PER_M) / 2;
    const hz = (sim.grid.height * WORLD_PER_M) / 2;
    this.sky = new Sky(this.scene, Math.hypot(hx, hz) + 12);
    const terrain = new Terrain(hx, hz, this.blockSize()); // a block of open grass before the countryside
    this.scene.add(terrain.build());
    this.scene.add(terrain.buildForest(6000));
    const rng = mulberry32(sim.config.seed + 1);
    this.buildGround();
    this.buildRoads();
    this.buildZones(rng);
    this.buildEntrances();
    this.buildBusStops();
    this.rebuildTrees();
    this.birds = new Birds((sim.grid.width * WORLD_PER_M) / 2);
    this.scene.add(this.birds.mesh);
    this.clouds = new Clouds(Math.max(sim.grid.width, sim.grid.height) * WORLD_PER_M * 3);
    this.scene.add(this.clouds.mesh);
    this.buildStreetLamps();
    this.buildSignals();
    this.buildTags();
    this.flatMesh = this.flat.build(this.flatMat, false, true);
    this.solidMesh = this.solid.build(this.solidMat, true, true);
    this.scene.add(this.flatMesh, this.solidMesh);
    const windows = windowTextures(this.renderer.capabilities.getMaxAnisotropy());
    this.facadeMat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      map: windows.map,
      emissiveMap: windows.glow,
      emissive: 0xffffff,
      emissiveIntensity: 0.6,
      roughness: 0.6,
      metalness: 0.1,
    });
    this.facadesMesh = this.facades.build(this.facadeMat, true, true);
    this.scene.add(this.facadesMesh);
    this.rSolidMesh = this.rSolid.build(this.solidMat, true, true);
    this.rFacadesMesh = this.rFacades.build(this.facadeMat, true, true);
    this.replaceable.push(this.rSolidMesh, this.rFacadesMesh);
    this.scene.add(this.rSolidMesh, this.rFacadesMesh);
    loadCityKit(`${import.meta.env.BASE_URL}models/`)
      .then((kit) => {
        this.cityKit = kit;
        this.applyBuildingStyle();
      })
      .catch((e) => console.warn('Building models failed to load; keeping the classic ones.', e));
    this.buildArcPool();
    this.effects = new Effects(this.scene);
    this.buildCars();
    this.buildLife();
    this.emergencyRouteHighlight = new THREE.LineSegments(
      new THREE.BufferGeometry(),
      new THREE.LineBasicMaterial({ color: 0x35d7ff, transparent: true, opacity: 1, depthTest: false }),
    );
    this.emergencyRouteHighlight.position.y = 0.62;
    this.emergencyRouteHighlight.renderOrder = 11;
    this.emergencyRouteHighlight.visible = false;
    this.scene.add(this.emergencyRouteHighlight);
    this.routeHighlight = new THREE.LineSegments(
      new THREE.BufferGeometry(),
      new THREE.LineBasicMaterial({ color: 0xffd166, transparent: true, opacity: 0.95, depthTest: false }),
    );
    this.routeHighlight.position.y = 0.55;
    this.routeHighlight.visible = false;
    this.scene.add(this.routeHighlight);
    const boids = new THREE.BufferGeometry();
    boids.setAttribute('position', new THREE.BufferAttribute(new Float32Array(MAX_BOID_VERTS * 3), 3).setUsage(THREE.DynamicDrawUsage));
    boids.setAttribute('color', new THREE.BufferAttribute(new Float32Array(MAX_BOID_VERTS * 3), 3).setUsage(THREE.DynamicDrawUsage));
    this.boidsLines = new THREE.LineSegments(boids, new THREE.LineBasicMaterial({ vertexColors: true, depthTest: false, transparent: true }));
    this.boidsLines.renderOrder = 8;
    this.boidsLines.frustumCulled = false;
    this.boidsLines.visible = false;
    this.scene.add(this.boidsLines);
    const glowMat = { color: 0xffd166, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false };
    const glow = new THREE.Mesh(new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ ...glowMat, map: radialGlow() }));
    glow.scale.set(1.7, 1, 1.1);
    const ring = new THREE.Mesh(new THREE.RingGeometry(0.46, 0.5, 48).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ ...glowMat }));
    ring.scale.set(1.7, 1, 0.9);
    this.proofCar = new THREE.Group();
    this.proofCar.add(glow, ring);
    this.proofCar.visible = false;
    this.scene.add(this.proofCar);
    // Probe start (green) and destination (red) pins.
    for (const color of [0x3ddc84, 0xff5a5a]) {
      const pin = new THREE.Mesh(
        mergeGeometries([new THREE.CylinderGeometry(0.1, 0.1, 4, 8).translate(0, 2, 0), new THREE.SphereGeometry(0.7, 14, 10).translate(0, 4.4, 0)])!,
        new THREE.MeshBasicMaterial({ color }),
      );
      pin.visible = false;
      this.scene.add(pin);
      this.probePins.push(pin);
    }

    this.scene.add(this.incidentGroup);

    this.resize();
    new ResizeObserver(() => this.resize()).observe(container);
  }

  private wx(x: number): number {
    return (x - this.sim.grid.width / 2) * WORLD_PER_M;
  }

  private wz(y: number): number {
    return (y - this.sim.grid.height / 2) * WORLD_PER_M;
  }

  resize(): void {
    const w = this.container.clientWidth;
    const h = this.container.clientHeight;
    if (w === 0 || h === 0) return;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h, true);
  }

  private blockSize(): number {
    return this.sim.grid.opts.spacing * WORLD_PER_M;
  }

  // Pavement under the simulated city; the terrain around it is grass.
  private buildGround(): void {
    const w = this.sim.grid.width * WORLD_PER_M + 3;
    const h = this.sim.grid.height * WORLD_PER_M + 3;
    this.flat.add(new THREE.PlaneGeometry(w, h), new THREE.Color(0x4a4d51), 0, 0.01, 0, -Math.PI / 2);
  }

  // Street lighting. A tall lamp post at the middle of every street (alternating sides, both
  // sides on arterials), and pedestrian lanterns along the pavements between the street trees.
  // Each lamp has its own switch-on point (aSwitch, a darkness 0..1), so at dusk they come on one
  // by one, and some come on early under a dark rain sky; off by day they are dull glass.
  private buildStreetLamps(): void {
    const { net } = this.sim.grid;
    const post = new THREE.Color(0x3a4048);
    const lamp = new THREE.Color(LAMP_COLOR);
    const rnd = mulberry32(this.sim.config.seed + 77);
    // Thousands of identical lamps: each part is one shared geometry drawn per lamp (instanced),
    // not a copy per lamp. The tall lamp's post and arm are built pointing along +x (towards the
    // street) and turned into place; the lantern's post and cap are one piece.
    const tallPost = new PropInstances(
      mergeGeometries([
        new THREE.CylinderGeometry(0.045, 0.06, 1.7, 5).translate(0, 0.85, 0),
        new THREE.BoxGeometry(0.42, 0.04, 0.04).translate(0.2, 1.68, 0),
      ])!,
      post,
    );
    const tallHead = new PropInstances(new THREE.BoxGeometry(0.24, 0.05, 0.12), lamp);
    const tallPool = new PropInstances(new THREE.CircleGeometry(1.05, 18), lamp);
    const lanternPost = new PropInstances(
      mergeGeometries([
        new THREE.CylinderGeometry(0.016, 0.024, 0.58, 6, 1, true).translate(0, 0.29, 0), // open: its ends are hidden
        new THREE.CylinderGeometry(0.045, 0.03, 0.03, 6).translate(0, 0.665, 0), // cap
      ])!,
      post,
    );
    const lanternHead = new PropInstances(new THREE.SphereGeometry(0.038, 6, 4), lamp);
    const lanternPool = new PropInstances(new THREE.CircleGeometry(0.55, 14), lamp);
    let k = 0;
    for (const link of net.links) {
      if (link.from > link.to) continue;
      const a = net.nodes[link.from];
      const b = net.nodes[link.to];
      const ax = this.wx(a.x);
      const az = this.wz(a.y);
      const len = Math.hypot(this.wx(b.x) - ax, this.wz(b.y) - az);
      const dx = (b.x - a.x) / link.length;
      const dz = (b.y - a.y) / link.length;
      const half = link.arterial ? 0.8 : 0.65;
      const mx = ax + dx * len / 2;
      const mz = az + dz * len / 2;
      const sides = link.arterial ? [-1, 1] : [k++ % 2 === 0 ? 1 : -1];
      for (const side of sides) {
        // Normal to the street, pointing to this side.
        const nx = -dz * side;
        const nz = dx * side;
        const px = mx + nx * (half + 0.45);
        const pz = mz + nz * (half + 0.45);
        const turn = Math.atan2(nz, -nx); // local +x towards the street
        const hx = px - nx * 0.4;
        const hz = pz - nz * 0.4;
        const at = { aSwitch: 0.25 + 0.2 * rnd() };
        tallPost.add(px, 0, pz, 0, turn);
        tallHead.add(hx, 1.64, hz, 0, turn, at);
        tallPool.add(hx, 0.27, hz, -Math.PI / 2, 0, at);
      }
      // Lanterns (about 4.5 m) near the kerb, halfway between the street trees (see
      // buildStreetTrees), clear of the tall lamp: both sides on arterials, alternating on locals.
      let j = 0;
      for (let t = 3.5; t < len - 2.4; t += 2.2) {
        if (Math.abs(t - len / 2) < 1.2) continue;
        const both = link.arterial ? [-1, 1] : [j % 2 === 0 ? 1 : -1];
        j++;
        for (const side of both) {
          const px = ax + dx * t - dz * side * (half + 0.16);
          const pz = az + dz * t + dx * side * (half + 0.16);
          const at = { aSwitch: 0.22 + 0.25 * rnd() };
          lanternPost.add(px, PAVE_TOP, pz);
          lanternHead.add(px, PAVE_TOP + 0.625, pz, 0, 0, at);
          lanternPool.add(px, PAVE_TOP + 0.006, pz, -Math.PI / 2, 0, at);
        }
      }
    }
    // The tall posts cast shadows; the lantern posts are too thin for theirs to show.
    const cell = this.propCell();
    // Only the thousands of lanterns are split by cell; the few hundred tall lamps aren't worth the draw calls.
    this.scene.add(tallPost.build(this.solidMat, true, true), lanternPost.buildCells(this.solidMat, false, true, cell));
    this.switchMaterial(this.lampHeadMat, 0.3);
    this.scene.add(tallHead.build(this.lampHeadMat, false, false), lanternHead.buildCells(this.lampHeadMat, false, false, cell));
    this.lampPoolMat = new THREE.MeshBasicMaterial({
      vertexColors: true,
      map: radialGlow(),
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    this.switchMaterial(this.lampPoolMat, 0);
    this.lampPools = new THREE.Group();
    this.lampPools.add(tallPool.build(this.lampPoolMat, false, false), lanternPool.buildCells(this.lampPoolMat, false, false, cell));
    this.scene.add(this.lampPools);
  }

  // The most numerous street props (lanterns, signal lamps) are split into a 4 by 4 grid of cells
  // over the city, so those off screen are culled.
  private propCell(): number {
    return (Math.max(this.sim.grid.width, this.sim.grid.height) * WORLD_PER_M) / 4 + 0.01;
  }

  // A lamp is lit once the darkness passes its aSwitch (a short fade); `off` is its brightness unlit.
  private lampDark = { value: 0 };
  private switchMaterial(m: THREE.MeshBasicMaterial, off: number): void {
    m.onBeforeCompile = (sh) => {
      sh.uniforms.uDark = this.lampDark;
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nattribute float aSwitch;\nuniform float uDark;\nvarying float vLit;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvLit = smoothstep(aSwitch, aSwitch + 0.03, uDark);');
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying float vLit;')
        .replace('#include <dithering_fragment>', `#include <dithering_fragment>\ngl_FragColor.rgb *= mix(${off.toFixed(2)}, 1.0, vLit);`);
    };
    m.customProgramCacheKey = () => `lamp-switch-${off}`;
  }

  // Arterials: solid double yellow centre line and white edge lines. Local streets: a dashed
  // white centre line. Markings stop short of the junctions.
  private addLaneMarkings(b: StaticBatch, arterial: boolean, x0: number, z0: number, x1: number, z1: number, yellow: THREE.Color, white: THREE.Color): void {
    const len = Math.hypot(x1 - x0, z1 - z0);
    const ux = (x1 - x0) / len;
    const uz = (z1 - z0) / len;
    const angle = -Math.atan2(uz, ux);
    const clear = 1.5; // junction box
    const span = len - 2 * clear;
    const y = 0.27;
    // A flat strip of the given length centred at distance `along` from the start, offset sideways.
    const strip = (along: number, length: number, side: number, width: number, color: THREE.Color) =>
      b.add(new THREE.PlaneGeometry(length, width).rotateX(-Math.PI / 2), color, x0 + ux * along - uz * side, y, z0 + uz * along + ux * side, 0, angle);
    if (arterial) {
      strip(len / 2, span, 0.045, 0.035, yellow);
      strip(len / 2, span, -0.045, 0.035, yellow);
      strip(len / 2, span, 0.68, 0.03, white);
      strip(len / 2, span, -0.68, 0.03, white);
    } else {
      const dash = 0.45;
      const gap = 0.4;
      const n = Math.floor((span + gap) / (dash + gap));
      const start = clear + (span - (n * (dash + gap) - gap)) / 2;
      for (let k = 0; k < n; k++) strip(start + k * (dash + gap) + dash / 2, dash, 0, 0.04, white);
    }
  }

  private buildRoads(): void {
    const { net } = this.sim.grid;
    const roads = new StaticBatch();
    const stripes = new StaticBatch();
    const yellow = new THREE.Color(0xd9b23a);
    const white = new THREE.Color(0xc9ced4);
    for (const link of net.links) {
      if (link.from > link.to) continue; // one mesh per two-way street
      const a = net.nodes[link.from];
      const b = net.nodes[link.to];
      const x0 = this.wx(a.x);
      const z0 = this.wz(a.y);
      const x1 = this.wx(b.x);
      const z1 = this.wz(b.y);
      const len = Math.hypot(x1 - x0, z1 - z0);
      const angle = -Math.atan2(z1 - z0, x1 - x0);
      // Each street keeps its vertex range so congestion can recolour it in place.
      const back = net.outLinks[link.to].find((id) => net.links[id].to === link.from)!;
      const geo = new THREE.BoxGeometry(len, 0.25, link.arterial ? 1.6 : 1.3);
      const vertexCount = geo.attributes.position.count;
      const color = new THREE.Color(link.arterial ? ROAD_COLORS.arterial : ROAD_COLORS.local);
      const firstVertex = roads.add(geo, color, (x0 + x1) / 2, 0.13, (z0 + z1) / 2, 0, angle);
      this.streets.push({ links: [link.id, back], arterial: link.arterial, firstVertex, vertexCount });
      this.addLaneMarkings(stripes, link.arterial, x0, z0, x1, z1, yellow, white);
    }
    this.roads = roads.build(new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.9 }), false, true);
    this.scene.add(this.roads);
    this.scene.add(stripes.build(new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.7 }), false, true));
    const nodeColor = new THREE.Color(ROAD_COLORS.local);
    for (const n of net.nodes) {
      const degree = net.outLinks[n.id].length;
      if (degree === 0) continue; // inside a superblock
      // Dead ends get a turning circle.
      const r = degree === 1 ? 1.9 : 1.3;
      this.flat.add(new THREE.CylinderGeometry(r, r, 0.26, 20), nodeColor, this.wx(n.x), 0.13, this.wz(n.y));
    }
  }

  // Draws the city layout from the simulation (sim/src/city/sites.ts): which block holds what,
  // and every site's lot. This only decides looks: heights, colours, roofs and trees.
  private buildZones(rng: Rng): void {
    const { net, blocks } = this.sim.grid;
    const layout = this.sim.layout;
    for (const z of this.sim.zones) {
      const plan = layout.blocks[z.id];
      const [a, b, c, d] = blocks[z.id].corners;
      const [tl, tr, br, bl] = [a, b, c, d].map((n) => net.nodes[n]);
      // Sides without a street (superblocks, dropped streets) run to the centreline so
      // neighbouring plates join up.
      const ins = (on: boolean) => (on ? BLOCK_INSET / WORLD_PER_M : 0);
      const st = plan.streets;
      // The sidewalk runs out to the road edge on sides with a street.
      const kerb = (on: boolean, p: number, q: number) => {
        if (!on) return 0;
        const link = net.outLinks[p].map((id) => net.links[id]).find((l) => l.to === q);
        return (link?.arterial ? ROAD_HALF.arterial : ROAD_HALF.local) / WORLD_PER_M;
      };
      const walk = [
        [tl.x + kerb(st.w, a, d), tl.y + kerb(st.n, a, b)],
        [tr.x - kerb(st.e, b, c), tr.y + kerb(st.n, a, b)],
        [br.x - kerb(st.e, b, c), br.y - kerb(st.s, d, c)],
        [bl.x + kerb(st.w, a, d), bl.y - kerb(st.s, d, c)],
      ].map(([x, y]) => new THREE.Vector3(this.wx(x), 0, this.wz(y)));
      this.flat.add(slab(walk, 0, PAVE_TOP), new THREE.Color(0x8a8c8f), 0, 0, 0);
      if (st.n && st.e && st.s && st.w) this.addWalkRing(z, walk);
      const tint = new THREE.Color(ZONE_HEX[z.type]);
      // Low-density blocks read as lawns; denser blocks as paved lots tinted by zone type.
      const plateColor =
        z.type === 'park' ? new THREE.Color(0x4c7236)
        : z.type === 'residential' && z.density < 0.45 ? new THREE.Color(0x567a3e).lerp(tint, 0.04)
        : new THREE.Color(0x5a5d61).lerp(tint, 0.06); // concrete, only a hint of the zone colour
      const quad = [
        [tl.x + ins(st.w), tl.y + ins(st.n)],
        [tr.x - ins(st.e), tr.y + ins(st.n)],
        [br.x - ins(st.e), br.y - ins(st.s)],
        [bl.x + ins(st.w), bl.y - ins(st.s)],
      ].map(([x, y]) => new THREE.Vector3(this.wx(x), 0.03, this.wz(y)));
      // A unit plane (same attributes as the rest of the batch) with its corners moved onto the quad.
      const plate = new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2);
      [quad[0], quad[1], quad[3], quad[2]].forEach((q, i) => plate.attributes.position.setXYZ(i, q.x, q.y, q.z));
      this.onPavement(() => this.flat.add(plate, plateColor, 0, 0, 0));
      const start = this.ranges();
      this.onPavement(() => this.drawBlock(plan, z, tint, rng));
      this.blockRanges.set(z.id, this.rangesSince(start));
    }
    // Superblocks (parks, the mall): their buildings' slots under key -1.
    this.curSlots = [];
    this.kitSlots.set(-1, this.curSlots);
    this.curTrees = [];
    this.treeSpots.set(-1, this.curTrees);
    this.curSpots = [];
    this.parkSpots.set(-1, this.curSpots);
    this.onPavement(() => {
      for (const sb of layout.superblocks) {
        if (sb.kind === 'park') this.addPark(this.area(sb.rect), rng, true);
        else this.addMall(this.area(sb.rect), rng);
      }
    });
    this.curSlots = null;
    this.curTrees = null;
    this.curSpots = null;
    this.buildStreetTrees(rng);
  }

  // A walk round a block along the middle of its pavement; busier downtown and round parks.
  private addWalkRing(z: Zone, kerb: THREE.Vector3[]): void {
    const cx = kerb.reduce((a, p) => a + p.x, 0) / kerb.length;
    const cz = kerb.reduce((a, p) => a + p.z, 0) / kerb.length;
    const inset = (BLOCK_INSET - ROAD_HALF.arterial) / 2;
    const pts = kerb.map((p) => new THREE.Vector2(p.x + Math.sign(cx - p.x) * inset, p.z + Math.sign(cz - p.z) * inset));
    const len = pts.reduce((a, p, k) => a + p.distanceTo(pts[(k + 1) % pts.length]), 0);
    const kind: WalkRing['kind'] = z.type === 'commercial' ? 'downtown' : z.type;
    const rate = { downtown: 0.45, park: 0.3, residential: 0.08, industrial: 0.05 }[kind];
    this.walkRings.push({ pts, y: PAVE_TOP, kind, people: Math.round(len * rate * (0.5 + z.density)) });
  }

  // People and parked cars; built again when a block is redrawn (its parking may have changed).
  private buildLife(): void {
    if (this.life) {
      this.scene.remove(this.life.group);
      this.life.group.traverse((o) => (o as THREE.InstancedMesh).isInstancedMesh && (o as THREE.InstancedMesh).dispose());
    }
    const car = this.fleet.get('sedan')!;
    this.life = new StreetLife(this.walkRings, [...this.parkSpots.values()].flat(), car.classic.body, this.bodyMat, WORLD_PER_M, BLOCK_INSET - ROAD_HALF.arterial);
    this.life.amount = { high: 1, medium: 0.5, low: 0.25 }[this.quality];
    this.life.raining = this.weatherNow === 'rain';
    this.scene.add(this.life.group);
    this.applyLifeModel();
  }

  // Parked cars as Kit cars with Graphics high or medium, the simple ones on low.
  private applyLifeModel(): void {
    if (!this.life) return;
    const model = this.vehicleStyle === 'models' ? this.kit?.vehicles.get('sedan') : undefined;
    const classic = this.fleet.get('sedan')!.classic.body;
    if (model) {
      const wheels = mergeGeometries(model.slots.map((sl) => (sl.right ? model.wheelR : model.wheelL).clone().translate(sl.x, sl.y, sl.z)))!;
      this.life.setCarModel(classic, this.bodyMat, { body: model.body, wheels, material: this.kit!.material });
    } else {
      this.life.setCarModel(classic, this.bodyMat, null);
    }
  }

  // Graphics quality (see Quality). Shadows go with the sun's castShadow, so materials recompile
  // on their own; the drawing buffer drops to one pixel per CSS pixel below high.
  setQuality(q: Quality): void {
    this.quality = q;
    this.sky.sun.castShadow = q === 'high';
    this.renderer.setPixelRatio(q === 'high' ? Math.min(window.devicePixelRatio || 1, MAX_PIXEL_RATIO) : 1);
    this.resize();
    this.birds.mesh.visible = q === 'high';
    this.clouds.mesh.visible = q !== 'low';
    if (this.life) this.life.amount = { high: 1, medium: 0.5, low: 0.25 }[q];
    this.effects.amount = q === 'high' ? 1 : q === 'medium' ? 0.6 : 0.35;
    const style: VehicleStyle = q === 'low' ? 'classic' : 'models';
    if (style !== this.vehicleStyle) this.setVehicleStyle(style);
  }

  // A fire leaves its building charred: darker while it burns, and it stays that way after. On the
  // City Kit buildings the instance is tinted; on the classic ones a sooty shell goes over it.
  charBuilding(site: Site, amount: number): void {
    const b = this.buildingAt(site);
    const key = `${site.id}`;
    let c = this.charred.get(key);
    if (!c) {
      c = { x: b.x, z: b.z, w: b.w, h: b.h, amount: 0, shell: null };
      this.charred.set(key, c);
    }
    if (amount <= c.amount + 0.01) return;
    c.amount = Math.min(1, amount);
    this.applyChar(c);
  }

  private applyChar(c: { x: number; z: number; w: number; h: number; amount: number; shell: THREE.Mesh | null }): void {
    const kitShown = this.kitBuildings?.group.visible ?? false;
    const tinted = kitShown && this.kitBuildings!.tint(c.x, c.z, 1 - 0.78 * c.amount);
    if (!tinted) {
      if (!c.shell) {
        c.shell = new THREE.Mesh(
          new THREE.BoxGeometry(c.w * 1.04, c.h * 1.02, c.w * 1.04).translate(0, (c.h * 1.02) / 2, 0),
          new THREE.MeshStandardMaterial({ color: 0x14100d, roughness: 1, transparent: true, depthWrite: false }),
        );
        c.shell.position.set(c.x, PAVE_LIFT, c.z);
        this.scene.add(c.shell);
      }
      (c.shell.material as THREE.MeshStandardMaterial).opacity = 0.75 * c.amount;
    }
    if (c.shell) c.shell.visible = !tinted;
  }

  // Draw with the three city batches lifted onto the pavement.
  private onPavement(draw: () => void): void {
    const batches = [this.flat, this.solid, this.facades, this.rSolid, this.rFacades];
    for (const b of batches) b.lift = PAVE_LIFT;
    try {
      draw();
    } finally {
      for (const b of batches) b.lift = 0;
    }
  }

  // A rectangle in sim metres as world units.
  private area(r: CityRect): Area {
    return { x0: this.wx(r.x0), x1: this.wx(r.x1), z0: this.wz(r.y0), z1: this.wz(r.y1) };
  }

  // Vertex counts of the three city batches, and the ranges added since such a count.
  private ranges(): number[] {
    return [this.flat.size, this.solid.size, this.facades.size, this.rSolid.size, this.rFacades.size];
  }

  private rangesSince(start: number[]): [number, number][] {
    const now = this.ranges();
    return start.map((s, k) => [s, now[k]]);
  }

  // Redraw the blocks and entrances of these sites after their kinds changed (a station moved):
  // their old geometry in the merged meshes is collapsed out of sight and drawn again in meshes
  // of their own.
  redrawSites(sites: Site[]): void {
    const meshes = [this.flatMesh, this.solidMesh, this.facadesMesh, this.rSolidMesh, this.rFacadesMesh];
    const hide = (ranges: [number, number][] | undefined) => {
      ranges?.forEach(([a, b], k) => {
        const pos = meshes[k].geometry.attributes.position as THREE.BufferAttribute;
        for (let v = a; v < b; v++) pos.setXYZ(v, 0, -50, 0);
        pos.needsUpdate = true;
      });
    };
    const redraw = (key: string, draw: () => void) => {
      for (const m of this.redrawn.get(key) ?? []) {
        this.scene.remove(m);
        m.geometry.dispose();
        this.replaceable = this.replaceable.filter((r) => r !== m);
      }
      const kept = [this.flat, this.solid, this.facades, this.rSolid, this.rFacades];
      this.flat = new StaticBatch();
      this.solid = new StaticBatch();
      this.facades = new StaticBatch();
      this.rSolid = new StaticBatch();
      this.rFacades = new StaticBatch();
      this.onPavement(draw);
      const made: THREE.Mesh[] = [];
      if (this.flat.size > 0) made.push(this.flat.build(this.flatMat, false, true));
      if (this.solid.size > 0) made.push(this.solid.build(this.solidMat, true, true));
      if (this.facades.size > 0) made.push(this.facades.build(this.facadeMat, true, true));
      if (this.rSolid.size > 0) this.replaceable.push(made[made.push(this.rSolid.build(this.solidMat, true, true)) - 1]);
      if (this.rFacades.size > 0) this.replaceable.push(made[made.push(this.rFacades.build(this.facadeMat, true, true)) - 1]);
      [this.flat, this.solid, this.facades, this.rSolid, this.rFacades] = kept;
      for (const m of made) this.scene.add(m);
      this.redrawn.set(key, made);
    };
    const layout = this.sim.layout;
    for (const block of new Set(sites.map((s) => s.zone))) {
      hide(this.blockRanges.get(block));
      this.blockRanges.delete(block);
      this.parkSpots.delete(block);
      const z = this.sim.zones[block];
      redraw(`block ${block}`, () => this.drawBlock(layout.blocks[block], z, new THREE.Color(ZONE_HEX[z.type]), mulberry32(this.sim.config.seed + block)));
    }
    for (const site of sites) {
      hide(this.siteRanges.get(site.id));
      this.siteRanges.delete(site.id);
      redraw(`site ${site.id}`, () => this.drawEntrance(site));
    }
    this.kitDirty = true;
    this.applyBuildingStyle();
    this.rebuildTrees();
    this.buildLife();
  }

  // City Kit buildings with Graphics high once the kits have loaded, the classic ones otherwise.
  private applyBuildingStyle(): void {
    const models = this.vehicleStyle === 'models' && this.cityKit !== null;
    if (models && this.kitDirty) {
      if (this.kitBuildings) {
        this.scene.remove(this.kitBuildings.group);
        this.kitBuildings.group.traverse((o) => (o as THREE.BatchedMesh).isBatchedMesh && (o as THREE.BatchedMesh).dispose());
      }
      this.kitBuildings = buildKitBuildings(this.cityKit!, [...this.kitSlots.values()].flat());
      this.scene.add(this.kitBuildings.group);
      this.kitDirty = false;
    }
    if (this.kitBuildings) this.kitBuildings.group.visible = models;
    for (const m of this.replaceable) m.visible = !models;
    for (const c of this.charred.values()) this.applyChar(c);
  }

  // Draw a building that the City Kit can replace: into the replaceable batches, and as a slot.
  // `w` and `d` are its world footprint along x and z, `face` the way its front faces.
  private replaceableBuilding(kind: BuildingKind, x: number, z: number, w: number, d: number, h: number, face: number, draw: () => void): void {
    const [solid, facades] = [this.solid, this.facades];
    this.solid = this.rSolid;
    this.facades = this.rFacades;
    try {
      draw();
    } finally {
      this.solid = solid;
      this.facades = facades;
    }
    const turned = Math.abs(Math.sin(face)) > 0.5; // the model's x runs along the world's z
    const seed = Math.abs(Math.sin(x * 12.9898 + z * 78.233) * 43758.5453) % 1; // not from rng: the layout stays as it was
    this.curSlots?.push({ kind, x, y: PAVE_LIFT, z, w: turned ? d : w, d: turned ? w : d, h, face, seed });
  }

  // A site's lot in world units, with its centre and smaller side.
  private lotArea(site: Site) {
    const q = this.area(site.lot);
    return { ...q, x: (q.x0 + q.x1) / 2, z: (q.z0 + q.z1) / 2, cell: Math.min(q.x1 - q.x0, q.z1 - q.z0) };
  }

  // Note a footprint (world units, centred) as covered in the block being drawn.
  private take(x: number, z: number, w: number, d: number): void {
    this.taken.push({ x0: x - w / 2, x1: x + w / 2, z0: z - d / 2, z1: z + d / 2 });
  }

  // Small structures in the space a block's buildings leave (see fill.ts).
  private drawFill(items: FillItem[]): void {
    const M = WORLD_PER_M;
    const boxAt = (it: FillItem, h: number, hex: number, y = 0, shrink = 1) =>
      this.solid.add(new THREE.BoxGeometry(it.w * shrink, h * M, it.d * shrink), new THREE.Color(hex), it.x, y + (h * M) / 2, it.z);
    const containers = [0xb0412e, 0x2f6aa3, 0x3b7d4a, 0xc58b2b];
    for (const it of items) {
      switch (it.kind) {
        case 'shed':
          boxAt(it, 2.2, 0x8a7a62);
          boxAt(it, 0.25, 0x5c4a3a, 2.2 * M, 1.08);
          break;
        case 'hedge':
          boxAt(it, 1.2, 0x2f5a32);
          break;
        case 'kiosk':
          boxAt(it, 2.5, 0x5d6f80);
          boxAt(it, 0.25, 0x39424c, 2.5 * M, 1.15);
          break;
        case 'transformer':
          boxAt(it, 1.6, 0x6b7a6e);
          break;
        case 'planter':
          boxAt(it, 0.6, 0x9a9890);
          boxAt(it, 0.35, 0x3d6b3a, 0.6 * M, 0.85);
          break;
        case 'tank':
          this.solid.add(new THREE.CylinderGeometry(it.w / 2, it.w / 2, 4 * M, 14), new THREE.Color(0xb8bcc0), it.x, 2 * M, it.z);
          break;
        case 'pallets':
          boxAt(it, 1, 0x9c7a4e);
          break;
        case 'container':
          boxAt(it, 2.6, containers[Math.floor(Math.abs(it.x * 97 + it.z * 31)) % containers.length]);
          break;
        case 'fence':
          boxAt(it, 1.8, 0x6d7278, 0, 1);
          break;
      }
    }
  }

  // Building styles vary block by block: towers, podiums, plazas and car parks downtown,
  // perimeter blocks or apartment lots in denser housing, houses along the streets in the
  // suburbs, sheds and container yards in industrial blocks.
  private drawBlock(plan: BlockPlan, z: Zone, tint: THREE.Color, rng: Rng): void {
    this.curSlots = [];
    this.kitSlots.set(plan.zone, this.curSlots);
    this.curTrees = [];
    this.treeSpots.set(plan.zone, this.curTrees);
    this.curSpots = [];
    this.parkSpots.set(plan.zone, this.curSpots);
    const lotKind: ParkSpot['kind'] = z.type === 'industrial' ? 'work' : z.type === 'residential' ? 'home' : 'shops';
    const face = (site: Site) => FACE[site.front];
    const r = this.area(plan.rect);
    const w = r.x1 - r.x0;
    const d = r.z1 - r.z0;
    const cx = (r.x0 + r.x1) / 2;
    const cz = (r.z0 + r.z1) / 2;
    const color = () => {
      const grey = 0.35 + (0.45 + 0.4 * rng()) * 0.25;
      return new THREE.Color(grey * 0.9, grey * 0.95, grey * 1.05).lerp(tint, 0.18);
    };
    const all = plan.sites.map((id) => this.sim.sites[id]);
    // Keep the ground round each door clear (driveway, canopy, dock or gate).
    this.taken = [];
    for (const site of all) this.take(this.wx(site.door.x), this.wz(site.door.y), 10 * WORLD_PER_M, 10 * WORLD_PER_M);
    // Stations are drawn by kind whatever the block's style (one may have moved here); the
    // style draws the rest.
    const isStation = (s: Site) => s.kind === 'hospital' || s.kind === 'fire_station' || s.kind === 'police_station';
    for (const site of all) if (isStation(site)) this.drawStation(site, rng);
    const sites = all.filter((s) => !isStation(s));
    const lot = (site: Site) => this.lotArea(site);
    switch (plan.style) {
      case 'tower_plaza':
      case 'towers':
      case 'parking':
        for (const site of sites) {
          const q = lot(site);
          if (site.kind === 'tower') this.addTower(q.x, q.z, q.cell, z.density, color(), rng, face(site));
          else if (site.kind === 'plaza') this.addPlaza(q, rng);
          else if (site.kind === 'parking') this.addParkingLot(q, rng, lotKind);
          else this.replaceableBuilding('shop', q.x, q.z, q.x1 - q.x0, q.z1 - q.z0, 2 * FLOOR, face(site), () => this.addBlock(q.x1 - q.x0, 2 * FLOOR, q.z1 - q.z0, q.x, 0, q.z, color(), rng));
        }
        break;
      case 'podium': {
        // One podium over the whole block with towers rising from it.
        const base = (2 + Math.floor(rng() * 2)) * FLOOR;
        const n = w > d * 1.3 ? 2 : 1;
        const towers = [...Array(n).keys()].map((k) => ({ x: r.x0 + (w / n) * (k + 0.5), h: (8 + 18 * z.density) * (0.6 + 0.5 * rng()), fp: Math.min(w / n, d) * 0.55 }));
        // Classic: a podium over the block with the towers on it. Kit: the towers, a little wider.
        this.replaceableBuilding('tower', towers[0].x, cz, towers[0].fp * 1.3, towers[0].fp * 1.3, base + towers[0].h, 0, () => {
          this.addBlock(w, base, d, cx, 0, cz, color(), rng);
          for (const t of towers) this.addBlock(t.fp, t.h, t.fp, t.x, base, cz, color(), rng);
        });
        for (const t of towers.slice(1)) this.curSlots?.push({ kind: 'tower', x: t.x, y: PAVE_LIFT, z: cz, w: t.fp * 1.3, d: t.fp * 1.3, h: base + t.h, face: 0, seed: (t.x * 0.37) % 1 });
        break;
      }
      case 'shed_yard': {
        // One big shed and a yard with shipping containers.
        const shedW = w * plan.split;
        this.addWarehouse(r.x0 + shedW / 2, cz, Math.min(shedW, d), color(), rng);
        this.addYard({ x0: r.x0 + shedW + 0.4, x1: r.x1, z0: r.z0, z1: r.z1 }, rng);
        break;
      }
      case 'warehouses':
        for (const site of sites) {
          const q = lot(site);
          this.addWarehouse(q.x, q.z, q.cell, color(), rng, face(site));
        }
        break;
      case 'perimeter': {
        // Apartment slabs round the edge, a green courtyard inside.
        const floors = Math.max(3, Math.round(((1.6 + 7 * z.density) * (0.7 + 0.4 * rng())) / FLOOR));
        const c = color();
        for (const site of sites) {
          const q = lot(site);
          this.replaceableBuilding('apartment', q.x, q.z, q.x1 - q.x0, q.z1 - q.z0, floors * FLOOR, face(site), () => this.addBlock(q.x1 - q.x0, floors * FLOOR, q.z1 - q.z0, q.x, 0, q.z, c, rng));
        }
        const t = Math.min(w, d) * 0.24;
        this.flat.add(new THREE.PlaneGeometry(w - 2 * t, d - 2 * t), new THREE.Color(0x3f5c34), cx, 0.05, cz, -Math.PI / 2);
        this.take(cx, cz, w - 2 * t, d - 2 * t);
        for (let k = 0; k < 3; k++) this.addTree(cx + (rng() - 0.5) * (w - 2 * t) * 0.6, cz + (rng() - 0.5) * (d - 2 * t) * 0.6, rng, 0.6);
        break;
      }
      case 'apartments':
        for (const site of sites) {
          const q = lot(site);
          this.addApartment(q.x, q.z, q.cell, z.density, color(), rng, face(site));
        }
        for (const e of plan.empty) {
          const q = this.area(e);
          this.addTree((q.x0 + q.x1) / 2, (q.z0 + q.z1) / 2, rng, 0.7);
        }
        break;
      case 'houses':
        for (const site of sites) this.drawHouse(site, rng);
        break;
      case 'park':
        this.addPark(r, rng, false);
        break;
      case 'station':
        // A station moved away: its building stays, put to other use.
        for (const site of sites) {
          const q = lot(site);
          this.replaceableBuilding('shop', q.x, q.z, (q.x1 - q.x0) * 0.8, (q.z1 - q.z0) * 0.8, 2 * FLOOR, face(site), () => this.addBlock((q.x1 - q.x0) * 0.8, 2 * FLOOR, (q.z1 - q.z0) * 0.8, q.x, 0, q.z, color(), rng));
        }
        break;
    }
    // A separate stream, so the fill does not change the buildings of later blocks.
    this.drawFill(fillBlock(r, this.taken, plan.style, mulberry32(plan.zone * 7919 + 13), WORLD_PER_M));
    this.taken = [];
    this.curSlots = null;
    this.curTrees = null;
  }

  // Every site's way in from its street: a dropped kerb, a driveway or path across the verge to
  // its door, and a marker by kind (lobby canopy, loading dock, park gate, car park barrier,
  // station doors). Houses draw the rest of their driveway themselves.
  private buildEntrances(): void {
    for (const site of this.sim.sites) {
      const start = this.ranges();
      this.onPavement(() => this.drawEntrance(site));
      this.siteRanges.set(site.id, this.rangesSince(start));
    }
  }

  // A shelter and a sign on the pavement beside each bus stop, level with where the bus waits.
  private buildBusStops(): void {
    const M = WORLD_PER_M;
    const frame = new THREE.Color(0x3a4048);
    const glass = new THREE.Color(0x8fb4c8);
    const sign = new THREE.Color(0x2a7bc0);
    for (const stop of this.sim.allBusStops) {
      const g = this.sim.traffic.lanes[stop.link].geom;
      const link = this.sim.grid.net.links[stop.link];
      const nx = -g.dy;
      const ny = g.dx;
      const edge = (link.arterial ? 5.7 : 4.65) - LANE_OFFSET;
      const along = Math.max(0, stop.pos - 6); // about the middle of a waiting bus
      const rot = -Math.atan2(g.dy, g.dx);
      // A box `w` m along the street, `d` across and `h` high, centred `across` m from the lane
      // centre and `off` m along from the stop, standing `y` m up.
      const put = (w: number, d: number, h: number, across: number, off: number, y: number, color: THREE.Color) => {
        const x = g.x0 + g.dx * (along + off) + nx * across;
        const z = g.y0 + g.dy * (along + off) + ny * across;
        this.solid.add(new THREE.BoxGeometry(w * M, h * M, d * M), color, this.wx(x), PAVE_TOP + (y + h / 2) * M, this.wz(z), 0, rot);
      };
      const back = edge + 2.6;
      put(4, 1.6, 0.15, back - 0.7, 0, 2.5, frame); // roof
      put(4, 0.1, 2.2, back, 0, 0.2, glass); // back panel
      for (const s of [-1.9, 1.9]) put(0.12, 0.12, 2.5, back, s, 0, frame);
      put(1.6, 0.4, 0.45, back - 0.4, 0, 0, frame); // bench
      put(0.1, 0.1, 2.6, edge + 0.6, 4, 0, frame); // sign post
      put(0.08, 0.7, 0.7, edge + 0.6, 4, 2.4, sign);
    }
  }

  private drawEntrance(site: Site): void {
    const net = this.sim.grid.net;
    const M = WORLD_PER_M;
    const concrete = new THREE.Color(0x8a8d91);
    const kerb = new THREE.Color(0xb4b7ba);
    const path = new THREE.Color(0xa59b84);
    const dark = new THREE.Color(0x39424c);
    if (site.kind === 'plaza') return; // open to the pavement all along
    const link = net.links[site.entrance.link];
    const g = this.sim.traffic.lanes[link.id].geom;
    // Along the street (dx, dy) and across it towards the lot (nx, ny), in metres.
    const nx = -g.dy;
    const ny = g.dx;
    const along = (site.door.x - g.x0) * g.dx + (site.door.y - g.y0) * g.dy;
    const deep = (site.door.x - g.x0) * nx + (site.door.y - g.y0) * ny; // lane centre to door
    const edge = (link.arterial ? 5.7 : 4.65) - LANE_OFFSET; // lane centre to road edge
    const at = (across: number) => ({ x: this.wx(g.x0 + g.dx * along + nx * across), z: this.wz(g.y0 + g.dy * along + ny * across) });
    const rot = -Math.atan2(g.dy, g.dx);
    // A box `w` m along the street, `d` m across it and `h` m high, its near face `from` m
    // from the lane centre and its middle `off` m along the street from the door.
    const put = (batch: StaticBatch, w: number, d: number, h: number, from: number, y: number, color: THREE.Color, off = 0) => {
      const c = at(from + d / 2);
      batch.add(new THREE.BoxGeometry(w * M, Math.max(h * M, 0.005), d * M), color, c.x + g.dx * off * M, y + (h * M) / 2, c.z + g.dy * off * M, 0, rot);
    };
    const isPark = site.kind === 'park';
    const width = { house: 3, warehouse: 7, parking: 6, mall: 7, hospital: 7, fire_station: 9, police_station: 6 }[site.kind as string] ?? (isPark ? 2.5 : 4);
    put(this.flat, width + 2, 1.2, 0.01, edge, PAVE_TOP - PAVE_LIFT + 0.002, kerb); // dropped kerb at the sidewalk edge
    if (deep > edge) put(this.flat, width, deep - edge, 0.01, edge, 0.045, isPark ? path : concrete);
    const lotDepth = site.front === 'n' || site.front === 's' ? site.lot.y1 - site.lot.y0 : site.lot.x1 - site.lot.x0;
    switch (site.kind) {
      case 'tower':
      case 'apartment':
      case 'shop':
        put(this.solid, 5, 2.5, 0.25, deep, 3.2 * M, dark); // lobby canopy
        for (const s of [-2.2, 2.2]) put(this.solid, 0.2, 0.2, 3.2, deep + 2.2, 0, dark, s);
        break;
      case 'warehouse':
        put(this.solid, 8, 2, 1.2, deep, 0, new THREE.Color(0x6e6c68)); // loading dock
        for (const s of [-3.3, 3.3]) put(this.solid, 0.3, 0.3, 0.5, deep - 0.3, 0, new THREE.Color(0xd8b23a), s); // bollards
        break;
      case 'park':
        for (const s of [-1.8, 1.8]) put(this.solid, 0.35, 0.35, 2, deep, 0, new THREE.Color(0x2c3a2e), s); // gate posts
        put(this.solid, 3.95, 0.15, 0.15, deep + 0.1, 2 * M, new THREE.Color(0x2c3a2e));
        break;
      case 'parking':
      case 'mall':
        put(this.solid, 0.3, 0.3, 1.1, deep + 0.5, 0, dark, -width / 2 - 0.3); // barrier post and arm
        put(this.solid, width, 0.12, 0.12, deep + 0.6, 1 * M, new THREE.Color(0xd0d0d0));
        for (let k = 0; k < 3; k++) put(this.solid, 0.8, 0.13, 0.13, deep + 0.6, 1.01 * M, new THREE.Color(0xc82828), -width / 2 + 1 + k * 2.2);
        break;
      case 'hospital':
      case 'police_station':
      case 'fire_station': {
        // Doors on the building's street face (stations fill 80% of their lot, centred).
        const face = deep + lotDepth * 0.1;
        if (site.kind === 'fire_station') {
          for (const s of [-2.3, 2.3]) put(this.solid, 3.8, 0.2, 3.6, face - 0.2, 0, new THREE.Color(0xd4d4d0), s); // engine bay doors
        } else {
          const tone = site.kind === 'hospital' ? new THREE.Color(0xd8262a) : new THREE.Color(0x2a4a8a);
          put(this.solid, 6, 3, 0.3, face - 3, 3 * M, tone); // canopy over the doors
          put(this.solid, 3, 0.2, 2.6, face - 0.2, 0, new THREE.Color(0x2a3440)); // glass doors
        }
        break;
      }
    }
  }

  // A house set back behind a lawn, a driveway from the street to its door, and sometimes a
  // pool or a tree in the back garden.
  private drawHouse(site: Site, rng: Rng): void {
    const q = this.area(site.lot);
    // Outward normal (towards the street) and the lot's depth along it.
    const [nx, nz] = { n: [0, -1], s: [0, 1], w: [-1, 0], e: [1, 0] }[site.front];
    const deep = nx !== 0 ? q.x1 - q.x0 : q.z1 - q.z0;
    const wide = nx !== 0 ? q.z1 - q.z0 : q.x1 - q.x0;
    const fx = nx !== 0 ? (nx < 0 ? q.x0 : q.x1) : (q.x0 + q.x1) / 2;
    const fz = nz !== 0 ? (nz < 0 ? q.z0 : q.z1) : (q.z0 + q.z1) / 2;
    const c = new THREE.Color().setHSL(0.08 + 0.06 * rng(), 0.18 + 0.2 * rng(), 0.55 + 0.2 * rng());
    this.addHouse(fx - nx * deep * 0.42, fz - nz * deep * 0.42, Math.min(wide, deep) * 1.05, c, rng, FACE[site.front]);
    // Driveway from the street to the door.
    const dl = deep * 0.3;
    const dx = this.wx(site.door.x);
    const dz = this.wz(site.door.y);
    this.flat.add(new THREE.PlaneGeometry(nx !== 0 ? dl : 0.5, nz !== 0 ? dl : 0.5), new THREE.Color(0x5a5f66), dx - nx * dl * 0.5, 0.045, dz - nz * dl * 0.5, -Math.PI / 2);
    // A car on the driveway, nose to the house, when the household is home.
    if (dl > 0.7) this.curSpots?.push({ x: dx - nx * dl * 0.55, y: PAVE_LIFT + 0.05, z: dz - nz * dl * 0.55, rot: Math.atan2(nz, -nx), kind: 'home', seed: rng() });
    const bx = fx - nx * deep * 0.88;
    const bz = fz - nz * deep * 0.88;
    const extra = rng();
    if (extra < 0.12) {
      this.flat.add(new THREE.PlaneGeometry(0.9, 0.55), new THREE.Color(0x3fa7c9), bx, 0.05, bz, -Math.PI / 2);
      this.take(bx, bz, 0.9, 0.55);
    }
    else if (extra < 0.55) this.addTree(bx + Math.abs(nz) * (rng() - 0.5) * wide * 0.5, bz + Math.abs(nx) * (rng() - 0.5) * wide * 0.5, rng, 0.55);
  }

  // Placeholder station buildings (their own models come later): a hospital with a red cross on
  // the roof, a red-brick fire station, a blue-grey police station.
  private drawStation(site: Site, rng: Rng): void {
    const q = this.area(site.lot);
    const x = (q.x0 + q.x1) / 2;
    const z = (q.z0 + q.z1) / 2;
    const w = (q.x1 - q.x0) * 0.8;
    const d = (q.z1 - q.z0) * 0.8;
    const look = {
      hospital: { color: 0xe4e6ea, floors: 6 },
      fire_station: { color: 0x9a3b2c, floors: 2 },
      police_station: { color: 0x4a5e7a, floors: 3 },
    }[site.kind as 'hospital' | 'fire_station' | 'police_station'];
    const h = look.floors * FLOOR;
    this.replaceableBuilding(site.kind as BuildingKind, x, z, w, d, h, FACE[site.front], () => {
      this.addBlock(w, h, d, x, 0, z, new THREE.Color(look.color), rng);
      if (site.kind === 'hospital') {
        const red = new THREE.Color(0xd8262a);
        const s = Math.min(w, d) * 0.4;
        this.solid.add(new THREE.BoxGeometry(s, 0.05, s * 0.3), red, x, h + 0.2, z);
        this.solid.add(new THREE.BoxGeometry(s * 0.3, 0.05, s), red, x, h + 0.2, z);
      }
    });
  }

  private addPlaza(r: Area, rng: Rng): void {
    this.taken.push({ ...r });
    const cx = (r.x0 + r.x1) / 2;
    const cz = (r.z0 + r.z1) / 2;
    this.flat.add(new THREE.PlaneGeometry(r.x1 - r.x0, r.z1 - r.z0), new THREE.Color(0x8d8a82), cx, 0.04, cz, -Math.PI / 2);
    this.solid.add(new THREE.CylinderGeometry(0.9, 0.95, 0.18, 20), new THREE.Color(0x9a978f), cx, 0.09, cz); // fountain
    this.flat.add(new THREE.CircleGeometry(0.8, 20), new THREE.Color(0x4aa3c8), cx, 0.19, cz, -Math.PI / 2);
    for (const [sx, sz] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
      this.addTree(cx + sx * (r.x1 - r.x0) * 0.32, cz + sz * (r.z1 - r.z0) * 0.32, rng, 0.6);
    }
  }

  // Painted bays; the cars in them come and go with the time of day (see streetLife.ts).
  private addParkingLot(r: Area, rng: Rng, kind: ParkSpot['kind']): void {
    this.taken.push({ ...r });
    const line = new THREE.Color(0xbfc4ca);
    this.flat.add(new THREE.PlaneGeometry(r.x1 - r.x0, r.z1 - r.z0), new THREE.Color(0x2b3036), (r.x0 + r.x1) / 2, 0.04, (r.z0 + r.z1) / 2, -Math.PI / 2);
    const bay = 0.4; // ~2.8 m
    const rowDepth = 0.75;
    for (let z = r.z0 + 0.3; z + rowDepth <= r.z1 - 0.2; z += rowDepth * 2 + 0.6) {
      for (let x = r.x0 + 0.3; x + bay <= r.x1 - 0.3; x += bay) {
        this.flat.add(new THREE.PlaneGeometry(0.025, rowDepth), line, x, 0.05, z + rowDepth / 2, -Math.PI / 2);
        // Nose in, alternate rows facing each other.
        const row = Math.round((z - r.z0 - 0.3) / (rowDepth * 2 + 0.6));
        this.curSpots?.push({ x: x + bay / 2, y: PAVE_LIFT + 0.045, z: z + rowDepth / 2, rot: row % 2 ? Math.PI / 2 : -Math.PI / 2, kind, seed: rng() });
      }
    }
  }

  // Concrete yard with stacks of shipping containers.
  private addYard(r: Area, rng: Rng): void {
    if (r.x1 - r.x0 < 1.5) return;
    this.taken.push({ ...r });
    const cz = (r.z0 + r.z1) / 2;
    this.flat.add(new THREE.PlaneGeometry(r.x1 - r.x0, r.z1 - r.z0), new THREE.Color(0x6b6a66), (r.x0 + r.x1) / 2, 0.04, cz, -Math.PI / 2);
    const colors = [0xb0412e, 0x2f6aa3, 0x3b7d4a, 0xc58b2b, 0x8a8f96];
    const cw = 0.36; // 2.5 m wide, 12 m long
    for (let x = r.x0 + 0.4; x + cw < r.x1 - 0.2; x += cw + 0.1) {
      if (rng() < 0.3) continue;
      const stack = 1 + Math.floor(rng() * 3);
      for (let k = 0; k < stack; k++) {
        const c = new THREE.Color(colors[Math.floor(rng() * colors.length)]);
        this.solid.add(new THREE.BoxGeometry(cw, 0.36, 1.7), c, x + cw / 2, 0.18 + 0.37 * k, cz - (r.z1 - r.z0) * 0.2);
      }
    }
  }

  // Lawn with crossing footpaths and trees; large parks also get a pond and a loop path.
  private addPark(r: Area, rng: Rng, large: boolean): void {
    this.taken.push({ ...r });
    const w = r.x1 - r.x0;
    const d = r.z1 - r.z0;
    const cx = (r.x0 + r.x1) / 2;
    const cz = (r.z0 + r.z1) / 2;
    const path = new THREE.Color(0xa59b84);
    this.flat.add(new THREE.PlaneGeometry(w, 0.35), path, cx, 0.045, cz, -Math.PI / 2);
    this.flat.add(new THREE.PlaneGeometry(0.35, d), path, cx, 0.046, cz, -Math.PI / 2);
    let pond: { x: number; z: number; r: number } | null = null;
    if (large) {
      pond = { x: cx + w * 0.22, z: cz - d * 0.2, r: Math.min(w, d) * 0.14 };
      const water = new THREE.CircleGeometry(pond.r, 28);
      water.scale(1.5, 1, 1);
      this.flat.add(water, new THREE.Color(0x3d7fa6), pond.x, 0.05, pond.z, -Math.PI / 2);
      const loop = Math.min(w, d) * 0.36;
      this.flat.add(new THREE.RingGeometry(loop, loop + 0.3, 48), path, cx, 0.047, cz, -Math.PI / 2);
    }
    const count = Math.round((w * d) / (large ? 9 : 12));
    for (let i = 0; i < count; i++) {
      const x = r.x0 + rng() * w;
      const z = r.z0 + rng() * d;
      if (Math.abs(x - cx) < 0.5 || Math.abs(z - cz) < 0.5) continue; // keep the paths clear
      if (pond && Math.hypot((x - pond.x) / 1.5, z - pond.z) < pond.r + 0.6) continue;
      this.addTree(x, z, rng, 0.8 + 0.4 * rng());
    }
  }

  // A big-box shopping centre with a large car park and trees along the edge.
  private addMall(r: Area, rng: Rng): void {
    this.taken.push({ ...r });
    const w = r.x1 - r.x0;
    const d = r.z1 - r.z0;
    const cx = (r.x0 + r.x1) / 2;
    this.addParkingLot({ x0: r.x0, x1: r.x1, z0: r.z0 + d * 0.48, z1: r.z1 }, rng, 'shops');
    const bw = w * 0.82;
    const bd = d * 0.38;
    const bz = r.z0 + d * 0.06 + bd / 2;
    const n = Math.max(2, Math.round(bw / bd));
    this.replaceableBuilding('shop', cx - bw / 2 + bw / n / 2, bz, bw / n, bd, 2 * FLOOR, 0, () => {
      this.solid.add(new THREE.BoxGeometry(bw, 2 * FLOOR, bd), new THREE.Color(0xc9c2b4), cx, FLOOR, bz);
      this.solid.add(new THREE.BoxGeometry(bw * 0.3, 2.6 * FLOOR, bd * 0.5), new THREE.Color(0x7d8b99), cx, 1.3 * FLOOR, bz + bd * 0.3); // entrance hall
      for (let k = 0; k < 4; k++) {
        this.solid.add(new THREE.BoxGeometry(bw * 0.12, 0.3, bd * 0.2), new THREE.Color(0x5b6570), cx - bw * 0.3 + k * bw * 0.2, 2 * FLOOR + 0.15, bz - bd * 0.1); // roof plant
      }
    });
    // The rest of the row of shops (the classic mall is one building, drawn above).
    for (let k = 1; k < n; k++) this.curSlots?.push({ kind: 'shop', x: cx - bw / 2 + (bw / n) * (k + 0.5), y: PAVE_LIFT, z: bz, w: bw / n, d: bd, h: 2 * FLOOR, face: 0, seed: (k * 0.29) % 1 });
    for (let x = r.x0 + 0.5; x < r.x1; x += 2.2) this.addTree(x, r.z1 - 0.3, rng, 0.6);
  }

  // Rows of trees along some streets: a third of local streets and half the arterials.
  private buildStreetTrees(rng: Rng): void {
    const net = this.sim.grid.net;
    const spots: [number, number][] = [];
    for (const link of net.links) {
      if (link.from > link.to || rng() > (link.arterial ? 0.5 : 0.33)) continue;
      const a = net.nodes[link.from];
      const b = net.nodes[link.to];
      const ax = this.wx(a.x);
      const az = this.wz(a.y);
      const len = Math.hypot(this.wx(b.x) - ax, this.wz(b.y) - az);
      const ux = (this.wx(b.x) - ax) / len;
      const uz = (this.wz(b.y) - az) / len;
      const off = (link.arterial ? 0.8 : 0.65) + 0.35;
      for (let t = 2.4; t < len - 2.4; t += 2.2) {
        if (Math.abs(t - len / 2) < 0.8) continue; // the street lamp
        for (const side of [-1, 1]) spots.push([ax + ux * t - uz * off * side, az + uz * t + ux * off * side]);
      }
    }
    // Kept as tree spots (see addTree); drawn with the others, swaying.
    const street: TreeSpot[] = spots.map(([x, z]) => {
      const sc = 0.8 + 0.4 * rng();
      return { x, y: PAVE_TOP, z, height: 1.5 * sc, kind: 'broadleaf', color: new THREE.Color(0x4f8540).multiplyScalar(0.75 + 0.5 * rng()) };
    });
    this.treeSpots.set(-3, street);
  }

  // Windowed walls from y0 to y0 + h, capped with a slightly wider parapet roof.
  private addBlock(w: number, h: number, d: number, x: number, y0: number, z: number, color: THREE.Color, rng: Rng): void {
    this.facades.add(facadeBox(w, h, d, rng), color, x, y0 + h / 2, z);
    this.take(x, z, w + 0.12, d + 0.12);
    const roof = color.clone().multiplyScalar(0.62);
    this.solid.add(new THREE.BoxGeometry(w + 0.12, 0.16, d + 0.12), roof, x, y0 + h + 0.08, z);
  }

  private addTower(x: number, z: number, cell: number, density: number, color: THREE.Color, rng: Rng, face = 0): void {
    const h = (6 + 20 * density) * (0.6 + 0.6 * rng());
    const fp = cell * (0.62 + 0.18 * rng());
    const foot = h > 8 ? Math.min(fp * 1.18, cell * 0.92) : fp;
    this.replaceableBuilding('tower', x, z, foot, foot, h, face, () => this.drawTower(x, z, cell, h, fp, color, rng));
  }

  private drawTower(x: number, z: number, cell: number, h: number, fp: number, color: THREE.Color, rng: Rng): void {
    let base = 0;
    if (h > 8) {
      // Podium: a wider lobby/retail base under the tower.
      base = 3 * FLOOR;
      this.addBlock(Math.min(fp * 1.18, cell * 0.92), base, Math.min(fp * 1.18, cell * 0.92), x, 0, z, color, rng);
    }
    let top = fp;
    if (h > 14 && rng() > 0.4) {
      // Setback: the upper third steps in.
      const lower = (h - base) * 0.65;
      this.addBlock(fp, lower, fp, x, base, z, color, rng);
      top = fp * 0.72;
      this.addBlock(top, h - base - lower, top, x, base + lower, z, color, rng);
    } else {
      this.addBlock(fp, h - base, fp, x, base, z, color, rng);
    }
    const plant = new THREE.Color(0x56606b);
    this.solid.add(new THREE.BoxGeometry(top * 0.4, 0.5, top * 0.3), plant, x, h + 0.41, z); // rooftop plant room
    if (h > 20) this.solid.add(new THREE.CylinderGeometry(0.04, 0.06, 3, 6), plant, x + top * 0.25, h + 1.66, z + top * 0.25);
  }

  private addApartment(x: number, z: number, cell: number, density: number, color: THREE.Color, rng: Rng, face = 0): void {
    const floors = Math.max(3, Math.round(((1.6 + 7 * density) * (0.6 + 0.6 * rng())) / FLOOR));
    const h = floors * FLOOR;
    const fp = cell * (0.6 + 0.2 * rng());
    const long = rng() > 0.5;
    const w = long ? fp : fp * 0.7;
    const d = long ? fp * 0.7 : fp;
    this.replaceableBuilding('apartment', x, z, w, d, h, face, () => {
      this.addBlock(w, h, d, x, 0, z, color, rng);
      if (rng() > 0.5) {
        // Water tank on the roof.
        this.solid.add(new THREE.CylinderGeometry(0.22, 0.22, 0.4, 10), new THREE.Color(0x6b5a4a), x + w * 0.2, h + 0.36, z - d * 0.15);
      }
    });
  }

  private addHouse(x: number, z: number, cell: number, color: THREE.Color, rng: Rng, face = 0): void {
    const fp = cell * (0.42 + 0.14 * rng());
    const h = 2 * FLOOR;
    const ox = (rng() - 0.5) * cell * 0.2;
    const oz = (rng() - 0.5) * cell * 0.2;
    // The model takes the house and its garage's room: about the lot's middle two thirds.
    this.replaceableBuilding('house', x, z, cell * 0.72, cell * 0.72, h + 0.55, face, () => this.drawHouseBody(x, z, fp, h, ox, oz, color, rng));
  }

  private drawHouseBody(x: number, z: number, fp: number, h: number, ox: number, oz: number, color: THREE.Color, rng: Rng): void {
    this.facades.add(facadeBox(fp, h, fp * 0.85, rng), color.clone().lerp(new THREE.Color(0xd8cbb8), 0.35), x + ox, h / 2, z + oz);
    this.take(x + ox, z + oz, fp * 1.2, fp * 1.05); // with the roof overhang
    // Hip roof: a four-sided cone turned 45 degrees, with a small overhang.
    const roofColors = [0x8a4a36, 0x4a5260, 0x6b4a3a, 0x5c3b32];
    const roof = new THREE.ConeGeometry(fp * 0.78, 0.55, 4);
    roof.scale(1, 1, 0.85);
    this.solid.add(roof, new THREE.Color(roofColors[Math.floor(rng() * roofColors.length)]), x + ox, h + 0.275, z + oz, 0, Math.PI / 4);
    if (rng() > 0.5) {
      // Garage on one side.
      const g = fp * 0.4;
      this.solid.add(new THREE.BoxGeometry(g, FLOOR * 0.9, g), color.clone().multiplyScalar(0.8), x + ox + fp * 0.5 + g * 0.5, FLOOR * 0.45, z + oz + fp * 0.2);
      this.take(x + ox + fp * 0.5 + g * 0.5, z + oz + fp * 0.2, g, g);
    }
  }

  // Warehouses have no window grid: plain walls, a sawtooth roof and a loading door.
  private addWarehouse(x: number, z: number, cell: number, color: THREE.Color, rng: Rng, face = 0): void {
    const h = 2.2 + 2.2 * rng();
    const fp = cell * (0.8 + 0.12 * rng());
    this.replaceableBuilding('warehouse', x, z, fp, fp, h + 0.6, face, () => this.drawWarehouse(x, z, fp, h, color, rng));
  }

  private drawWarehouse(x: number, z: number, fp: number, h: number, color: THREE.Color, rng: Rng): void {
    const wall = color.clone().multiplyScalar(0.85);
    this.solid.add(new THREE.BoxGeometry(fp, h, fp), wall, x, h / 2, z);
    this.take(x, z, fp + 0.2, fp);
    const ridges = 4;
    const r = fp / ridges / Math.sqrt(3); // triangle with base fp / ridges
    const ridgeColor = new THREE.Color(0x5a6470);
    for (let k = 0; k < ridges; k++) {
      const rx = x - fp / 2 + (fp / ridges) * (k + 0.5);
      this.solid.add(new THREE.CylinderGeometry(r, r, fp, 3), ridgeColor, rx, h + r / 2, z, -Math.PI / 2);
    }
    const door = new THREE.Color(0x2a3038);
    this.solid.add(new THREE.BoxGeometry(0.06, 1.2, fp * 0.3), door, x + fp / 2 + 0.03, 0.6, z);
    if (rng() > 0.6) {
      const stackColor = new THREE.Color(0x4a5560);
      this.solid.add(new THREE.CylinderGeometry(0.3, 0.38, h + 4, 8), stackColor, x + fp * 0.3, (h + 4) / 2, z + fp * 0.3);
    }
  }

  // A tree (see nature.ts): kept as a spot and drawn with the others, swaying. The random draws
  // are the same as when trees were drawn here, so the rest of the layout does not change.
  private addTree(x: number, z: number, rng: Rng, scale = 1): void {
    const h = (2 + rng() * 1.6) * scale;
    const shade = 0.8 + 0.4 * rng();
    this.take(x, z, 2 * scale, 2 * scale);
    const conifer = rng() > 0.5;
    if (!conifer) rng(); // the old sphere's size
    const spot: TreeSpot = conifer
      ? { x, y: this.solid.lift, z, height: h * 1.0, kind: 'conifer', color: new THREE.Color(0x2f6136).multiplyScalar(shade) }
      : { x, y: this.solid.lift, z, height: h * 0.95, kind: 'broadleaf', color: new THREE.Color(0x4a7f3c).multiplyScalar(shade) };
    (this.curTrees ?? this.treeSpots.get(-2)!).push(spot);
  }

  // All the trees, drawn again (after the city is built, and after blocks are redrawn).
  private rebuildTrees(): void {
    if (this.trees) {
      this.scene.remove(this.trees.group);
      this.trees.group.traverse((o) => (o as THREE.InstancedMesh).isInstancedMesh && (o as THREE.InstancedMesh).dispose());
    }
    this.trees = buildTrees([...this.treeSpots.values()].flat());
    this.scene.add(this.trees.group);
  }

  // One instanced mesh per vehicle type (see vehicles.ts), plus a matching mesh for its
  // night lights that shares the body's instance matrices.
  private buildCars(): void {
    const W = CAR_WIDTH * WORLD_PER_M;
    const bodyMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.4, metalness: 0.2 });
    this.bodyMat = bodyMat;
    for (const kind of VEHICLE_KINDS) {
      const geo = vehicleGeometry(kind, WORLD_PER_M, W);
      const body = new THREE.InstancedMesh(geo.body, bodyMat, MAX_CARS);
      body.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      const far = new THREE.InstancedMesh(geo.body, bodyMat, MAX_CARS);
      far.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      // The lamps: one pose per car (near or far), kept in the brake mesh and shared.
      const brake = new THREE.InstancedMesh(geo.brake, this.brakeMat, MAX_CARS);
      brake.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      const lights = new THREE.InstancedMesh(geo.lights, this.carLightMat, MAX_CARS);
      lights.instanceMatrix = brake.instanceMatrix;
      const left = new THREE.InstancedMesh(geo.indicatorL, this.brakeMat, MAX_CARS);
      left.instanceMatrix = brake.instanceMatrix;
      const right = new THREE.InstancedMesh(geo.indicatorR, this.brakeMat, MAX_CARS);
      right.instanceMatrix = brake.instanceMatrix;
      let sirens: [THREE.InstancedMesh, THREE.InstancedMesh] | null = null;
      if (geo.sirenA && geo.sirenB) {
        sirens = [new THREE.InstancedMesh(geo.sirenA, this.brakeMat, MAX_CARS), new THREE.InstancedMesh(geo.sirenB, this.brakeMat, MAX_CARS)];
        for (const m of sirens) m.instanceMatrix = brake.instanceMatrix;
      }
      for (const m of [body, far, lights, brake, left, right, ...(sirens ?? [])]) {
        m.count = 0;
        m.frustumCulled = false;
        this.scene.add(m);
      }
      this.carLights.push(lights);
      const classic = {
        body: geo.body,
        sirens: geo.sirenA && geo.sirenB ? ([geo.sirenA, geo.sirenB] as [THREE.BufferGeometry, THREE.BufferGeometry]) : null,
        lamps: { lights: geo.lights, brake: geo.brake, indicatorL: geo.indicatorL, indicatorR: geo.indicatorR },
      };
      this.fleet.set(kind, { body, far, nn: 0, nf: 0, lights, brake, left, right, sirens, n: 0, classic, wheels: null });
    }
    // The Kenney models load in the background; until then (or if they fail) the classic ones show.
    loadKenneyKit(`${import.meta.env.BASE_URL}models/kenney-car-kit/`, WORLD_PER_M, W)
      .then((kit) => {
        this.kit = kit;
        this.setVehicleStyle(this.vehicleStyle);
      })
      .catch((e) => console.warn('Vehicle models failed to load; keeping the classic ones.', e));
    this.sirenMesh = new THREE.InstancedMesh(
      new THREE.SphereGeometry(0.32, 10, 8),
      new THREE.MeshBasicMaterial({ depthTest: false }),
      MAX_CARS,
    );
    this.sirenMesh.count = 0;
    this.sirenMesh.frustumCulled = false;
    this.sirenMesh.renderOrder = 12;
    this.scene.add(this.sirenMesh);
  }

  // A driveway beside a lane: the point `along` metres down the lane, moved DRIVEWAY_M to the
  // right (y-down), into the block whose buildings face that street.
  private driveway(laneId: number, along: number): { x: number; y: number; hx: number; hy: number } {
    const p = this.sim.traffic.lanes[laneId].geom.pose(along);
    return { x: p.x - p.hy * DRIVEWAY_M, y: p.y + p.hx * DRIVEWAY_M, hx: p.hx, hy: p.hy };
  }

  // Model vehicles (Kenney) or the classic built-in ones. Switching swaps the body geometry and
  // material; the lights stay as they are, with the siren glows moved up onto the model's roof.
  setVehicleStyle(style: VehicleStyle): void {
    this.vehicleStyle = style;
    this.applyBuildingStyle();
    const kit = style === 'models' ? this.kit : null;
    for (const [kind, f] of this.fleet) {
      const model = kit?.vehicles.get(kind);
      f.body.geometry = model ? model.body : f.classic.body;
      f.body.material = model ? kit!.material : this.bodyMat;
      // Lamps on the model's own head and tail lamps.
      const lamps = model ? model.lights : f.classic.lamps;
      f.lights.geometry = lamps.lights;
      f.brake.geometry = lamps.brake;
      f.left.geometry = lamps.indicatorL;
      f.right.geometry = lamps.indicatorR;
      if (f.sirens && f.classic.sirens) {
        const lift = model ? Math.max(0, model.top - this.topOf(f.classic.body)) : 0;
        f.sirens.forEach((m, k) => {
          m.geometry = lift > 0 ? f.classic.sirens![k].clone().translate(0, lift, 0) : f.classic.sirens![k];
        });
      }
      if (model && !f.wheels) {
        const make = (g: THREE.BufferGeometry) => {
          const m = new THREE.InstancedMesh(g, kit!.material, MAX_CARS * 2);
          m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
          m.count = 0;
          m.frustumCulled = false;
          this.scene.add(m);
          return m;
        };
        f.wheels = { left: make(model.wheelL), right: make(model.wheelR), nl: 0, nr: 0 };
      }
      if (f.wheels) f.wheels.left.visible = f.wheels.right.visible = model !== undefined;
    }
    this.applyLifeModel();
  }

  private topOf(g: THREE.BufferGeometry): number {
    g.computeBoundingBox();
    return g.boundingBox!.max.y;
  }

  private placeCar(kind: VehicleKind, trip: Trip, x: number, y: number, hx: number, hy: number, lift: number, scale: number, braking: boolean, turn: Turn = null, siren = false, v = 0, acc = 0): void {
    const f = this.fleet.get(kind)!;
    if (f.n >= MAX_CARS) return;
    const yaw = -Math.atan2(hy, hx);
    this.tmp.position.set(this.wx(x), lift, this.wz(y));
    this.tmp.scale.setScalar(scale);
    // The Kit model only near the camera; beyond CAR_LOD the classic body stands in.
    const near = this.camera.position.distanceToSquared(this.tmp.position) < CAR_LOD * CAR_LOD;
    const model = near && f.wheels?.left.visible ? this.kit?.vehicles.get(kind) : undefined;
    if (model && f.wheels) {
      // Steer and roll from how fast the heading turns per metre driven; spin from the distance.
      const now = this.sim.time;
      let st = this.motion.get(trip.id);
      if (!st) {
        st = { h: yaw, t: now, spin: 0, steer: 0, pitch: 0, roll: 0, seen: 0 };
        this.motion.set(trip.id, st);
      }
      st.seen = this.motionFrame;
      const dt = Math.min(1, Math.max(0, now - st.t));
      let dh = yaw - st.h;
      dh = Math.atan2(Math.sin(dh), Math.cos(dh));
      const ds = v * dt; // m
      const k = ds > 0.05 ? dh / ds : 0; // rad per m, positive turning left
      const ease = Math.min(1, dt * 5);
      const wheelbase = Math.abs(model.slots[0].x - model.slots[model.slots.length - 1].x) / WORLD_PER_M;
      st.steer += (THREE.MathUtils.clamp(Math.atan(wheelbase * k), -MAX_STEER, MAX_STEER) - st.steer) * ease;
      st.pitch += (THREE.MathUtils.clamp(acc * PITCH_PER_ACC, -MAX_PITCH, MAX_PITCH) - st.pitch) * ease;
      st.roll += (THREE.MathUtils.clamp(v * v * k * ROLL_PER_ACC, -MAX_ROLL, MAX_ROLL) - st.roll) * ease;
      st.spin = (st.spin + (ds * WORLD_PER_M) / (model.radius * scale)) % (2 * Math.PI);
      st.h = yaw;
      st.t = now;
      // Wheels: on the car's frame without the body's pitch and roll.
      this.tmp.rotation.set(0, yaw, 0);
      this.tmp.updateMatrix();
      this.baseMatrix.copy(this.tmp.matrix);
      const w = f.wheels;
      // Wheels are most of a model's triangles; beyond WHEEL_NEAR they are a few pixels, so skip them.
      const wheelsShown = this.camera.position.distanceToSquared(this.tmp.position) < WHEEL_NEAR * WHEEL_NEAR;
      for (const slot of wheelsShown ? model.slots : []) {
        const mesh = slot.right ? w.right : w.left;
        const n = slot.right ? w.nr++ : w.nl++;
        if (n >= MAX_CARS * 2) continue;
        this.wheelMatrix.makeTranslation(slot.x, slot.y, slot.z);
        if (slot.front) this.wheelMatrix.multiply(this.partMatrix.makeRotationY(st.steer));
        this.wheelMatrix.multiply(this.partMatrix.makeRotationZ(-st.spin));
        mesh.setMatrixAt(n, this.partMatrix.multiplyMatrices(this.baseMatrix, this.wheelMatrix));
      }
      this.tmp.rotation.set(st.roll, yaw, st.pitch, 'YZX');
    } else {
      this.tmp.rotation.set(0, yaw, 0);
    }
    this.tmp.updateMatrix();
    this.tmp.rotation.order = 'XYZ';
    const paint = vehiclePaint(trip, kind, this.tmpColor);
    if (model || !f.wheels?.left.visible) {
      // Near (or Graphics low, where the near mesh is the classic body anyway).
      f.body.setMatrixAt(f.nn, this.tmp.matrix);
      f.body.setColorAt(f.nn++, paint);
    } else {
      f.far.setMatrixAt(f.nf, this.tmp.matrix);
      f.far.setColorAt(f.nf++, paint);
    }
    f.brake.setMatrixAt(f.n, this.tmp.matrix);
    f.brake.setColorAt(f.n, braking ? BRAKE_ON : BRAKE_OFF);
    f.left.setColorAt(f.n, this.blinkOn && turn === 'left' ? INDICATOR_ON : BRAKE_OFF);
    f.right.setColorAt(f.n, this.blinkOn && turn === 'right' ? INDICATOR_ON : BRAKE_OFF);
    if (f.sirens) {
      // Red and blue flash in turn, each with a quick double flash.
      f.sirens[0].setColorAt(f.n, siren && this.sirenPhase === 0 ? SIREN_RED : BRAKE_OFF);
      f.sirens[1].setColorAt(f.n, siren && this.sirenPhase === 1 ? SIREN_BLUE : BRAKE_OFF);
    }
    f.n++;
  }

  // Heading change (rad, positive to the right) of a car moving across the road: from how its
  // sideways offset (m) changed over the distance it drove since the last frame, eased.
  private sideSteer(id: number, off: number, v: number, now: number): number {
    let st = this.sideways.get(id);
    if (!st) {
      st = { off, t: now, a: 0, seen: this.motionFrame };
      this.sideways.set(id, st);
    }
    st.seen = this.motionFrame;
    const ds = v * Math.max(0, now - st.t);
    if (ds > 0.02) {
      const target = THREE.MathUtils.clamp(Math.atan2(off - st.off, ds), -0.6, 0.6);
      st.a += (target - st.a) * Math.min(1, ds / 3);
      st.off = off;
      st.t = now;
    } else if (v < 0.1) {
      st.a *= 0.9; // stopped: straighten up
      st.off = off;
      st.t = now;
    }
    return st.a;
  }

  // Indicating out round a blocked stretch (left) and back in (right).
  private passTurn(veh: Vehicle): Turn {
    const st = this.sideways.get(veh.trip.id);
    return st && st.a > 0.02 ? 'right' : 'left';
  }

  // Which way a car is about to turn: on a turning connector, or approaching one.
  private turnAhead(veh: Vehicle): Turn {
    const traffic = this.sim.traffic;
    if (veh.conn) return veh.conn.kind === 'through' ? null : veh.conn.kind;
    if (veh.ri === veh.route.length - 1) return null;
    const lane = traffic.lanes[veh.route[veh.ri]];
    if (lane.geom.length - veh.pos > INDICATE_M) return null;
    const kind = traffic.connector(veh.route[veh.ri], veh.route[veh.ri + 1]).kind;
    return kind === 'through' ? null : kind;
  }

  // Side of the heading a point lies on (y-down: positive cross product is the right).
  private sideOf(px: number, py: number, hx: number, hy: number, tx: number, ty: number): Turn {
    return hx * (ty - py) - hy * (tx - px) > 0 ? 'right' : 'left';
  }

  private syncCars(): void {
    const traffic = this.sim.traffic;
    const now = this.sim.time;
    this.blinkOn = performance.now() % 700 < 380; // real time, so the blink rate ignores sim speed
    const flash = performance.now() % 600;
    this.sirenPhase = flash < 80 || (flash > 140 && flash < 220) ? 0 : flash > 300 && (flash < 380 || (flash > 440 && flash < 520)) ? 1 : -1;
    for (const f of this.fleet.values()) {
      f.n = 0;
      f.nn = 0;
      f.nf = 0;
      if (f.wheels) f.wheels.nl = f.wheels.nr = 0;
    }
    this.sirenCount = 0;
    this.motionFrame++;
    for (const veh of traffic.vehicles) {
      const kind = veh.trip.kind ?? 'sedan';
      const p = traffic.drawPose(veh);
      // A flashing beacon over each unit with its siren on, for the overview; close up, the
      // model's own light bar shows instead.
      this.tmp.position.set(this.wx(p.x), 0.68, this.wz(p.y));
      if (veh.siren && this.sirenCount < MAX_CARS && this.camera.position.distanceTo(this.tmp.position) > BEACON_NEAR) {
        this.tmp.rotation.set(0, 0, 0);
        this.tmp.scale.setScalar(1);
        this.tmp.updateMatrix();
        this.sirenMesh.setMatrixAt(this.sirenCount, this.tmp.matrix);
        this.sirenMesh.setColorAt(this.sirenCount, this.tmpColor.setHex(performance.now() % 500 < 250 ? 0xff2638 : 0x258bff));
        this.sirenCount++;
      }
      const age = now - veh.departTime;
      if (age >= 0 && age < DEPART_S) {
        // Pulling out of a driveway beside the street: straight out to the kerb, then turning
        // to join the car's real position on the road. Pulling out to the left, the driveway
        // is beside the other lane and the car crosses it.
        const lane = traffic.lanes[veh.route[0]];
        const along = Math.max(veh.len, veh.trip.departPos ?? DEPART_FRAC * lane.geom.length) - veh.len / 2;
        const d = veh.trip.departLeft
          ? this.driveway(this.sim.grid.net.reverse(lane.link.id)!, lane.geom.length - along)
          : this.driveway(lane.link.id, along);
        const lot = new THREE.Vector2(d.x, d.y);
        const road = new THREE.Vector2(p.x, p.y);
        const c = new THREE.Vector2(d.x + d.hy * (DRIVEWAY_M - 1), d.y - d.hx * (DRIVEWAY_M - 1));
        const s = ease(age / DEPART_S);
        bezier(lot, c, road, s, this.bp, this.bd);
        // Indicates towards the road it is pulling onto.
        const turn = s < 0.7 ? this.sideOf(this.bp.x, this.bp.y, this.bd.x, this.bd.y, p.x + p.hx * 20, p.y + p.hy * 20) : null;
        this.placeCar(kind, veh.trip, this.bp.x, this.bp.y, this.bd.x, this.bd.y, PAVE_TOP + 0.01 - (PAVE_TOP + 0.01 - 0.26) * s, 0.6 + 0.4 * s, false, turn, veh.siren, (DRIVEWAY_M + 6) / DEPART_S);
      } else {
        // On the road surface; brake lights while slowing down or held at a stop. A car making way
        // for a siren sits up to SHOULDER_M to the right, indicating while it pulls over; one
        // passing a blocked stretch drives out in the oncoming lane.
        const off = veh.shift * SHOULDER_M - veh.pass * 2 * LANE_OFFSET;
        const turn = veh.yielding && veh.shift < 1 ? 'right' : veh.pass > 0 && veh.pass < 1 ? this.passTurn(veh) : this.turnAhead(veh);
        // Steered towards where it is moving across the road, so it drives out and back rather
        // than sliding sideways.
        const a = this.sideSteer(veh.trip.id, off, veh.v, now);
        const c = Math.cos(a);
        const sn = Math.sin(a);
        const hx = p.hx * c - p.hy * sn;
        const hy = p.hy * c + p.hx * sn;
        this.placeCar(kind, veh.trip, p.x - p.hy * off, p.y + p.hx * off, hx, hy, 0.26, 1, veh.acc < -0.8 || veh.v < 0.5, turn, veh.siren, veh.v, veh.acc);
      }
    }
    // Cars that reached their destination this frame turn off into their lot.
    for (const veh of this.lastVehicles) {
      if (traffic.vehicles.has(veh) || veh.ri !== veh.route.length - 1 || veh.stoppedFor >= 180) continue; // still driving, or removed by the gridlock guard
      const p = traffic.drawPose(veh);
      // Turning off the street into a driveway beside it, across the other lane for a left turn.
      const p0 = new THREE.Vector2(p.x, p.y);
      const side = veh.arriveLeft ? -(DRIVEWAY_M + 2 * LANE_OFFSET) : DRIVEWAY_M;
      const p2 = new THREE.Vector2(p.x + p.hx * 6 - p.hy * side, p.y + p.hy * 6 + p.hx * side);
      const c = new THREE.Vector2(p.x + p.hx * 6, p.y + p.hy * 6);
      const dist = p0.distanceTo(c) + c.distanceTo(p2);
      const turn = this.sideOf(p.x, p.y, p.hx, p.hy, p2.x, p2.y);
      this.parking.push({ trip: veh.trip, kind: veh.trip.kind ?? 'sedan', p0, c, p2, start: now, dur: dist / PARK_SPEED, turn });
    }
    this.lastVehicles = new Set(traffic.vehicles);
    this.parking = this.parking.filter((pk) => now - pk.start < pk.dur && now >= pk.start);
    for (const pk of this.parking) {
      const s = ease((now - pk.start) / pk.dur);
      bezier(pk.p0, pk.c, pk.p2, s, this.bp, this.bd);
      this.placeCar(pk.kind, pk.trip, this.bp.x, this.bp.y, this.bd.x, this.bd.y, 0.26 + (PAVE_TOP + 0.01 - 0.26) * s, 1 - 0.4 * s, true, s < 0.6 ? pk.turn : null, false, PARK_SPEED);
    }
    for (const f of this.fleet.values()) {
      f.body.count = f.nn;
      f.far.count = f.nf;
      f.lights.count = f.n;
      f.brake.count = f.n;
      f.left.count = f.n;
      f.right.count = f.n;
      for (const m of f.sirens ?? []) m.count = f.n;
      if (f.wheels) {
        f.wheels.left.count = Math.min(f.wheels.nl, MAX_CARS * 2);
        f.wheels.right.count = Math.min(f.wheels.nr, MAX_CARS * 2);
        for (const w of [f.wheels.left, f.wheels.right]) {
          w.instanceMatrix.clearUpdateRanges();
          w.instanceMatrix.addUpdateRange(0, Math.max(1, w.count) * 16);
          w.instanceMatrix.needsUpdate = true;
        }
      }
      // Upload only the slots in use, not all MAX_CARS.
      const upload = (a: THREE.BufferAttribute | null | undefined, count: number, size: number) => {
        if (!a || count === 0) return;
        a.clearUpdateRanges();
        a.addUpdateRange(0, count * size);
        a.needsUpdate = true;
      };
      upload(f.body.instanceMatrix, f.nn, 16);
      upload(f.far.instanceMatrix, f.nf, 16);
      upload(f.brake.instanceMatrix, f.n, 16);
      upload(f.body.instanceColor, f.nn, 3);
      upload(f.far.instanceColor, f.nf, 3);
      for (const m of [f.brake, f.left, f.right, ...(f.sirens ?? [])]) upload(m.instanceColor, f.n, 3);
    }
    for (const [id, st] of this.motion) if (st.seen !== this.motionFrame) this.motion.delete(id);
    for (const [id, st] of this.sideways) if (st.seen !== this.motionFrame) this.sideways.delete(id);
    this.sirenMesh.count = this.sirenCount;
    this.sirenMesh.instanceMatrix.needsUpdate = true;
    if (this.sirenMesh.instanceColor) this.sirenMesh.instanceColor.needsUpdate = true;
  }

  // Signal heads on every approach to a signalised junction, stop signs at all-way stops.
  // Poles, housings and signs are static; the lamps are one instanced mesh recoloured on change.
  private buildSignals(): void {
    const net = this.sim.grid.net;
    const traffic = this.sim.traffic;
    const pole = new THREE.Color(0x30343a);
    const housing = new THREE.Color(0x15181c);
    const stopRed = new THREE.Color(0xb3191c);
    const white = new THREE.Color(0xf2f2f2);
    const lampPos: THREE.Vector3[] = [];
    // Poles, housings and stop signs repeat at every junction: one shared geometry each, instanced.
    const stopPost = new PropInstances(new THREE.CylinderGeometry(0.02, 0.02, 0.5, 5), pole);
    const stopSign = new PropInstances(new THREE.CylinderGeometry(0.11, 0.11, 0.015, 8).rotateX(Math.PI / 2).rotateZ(Math.PI / 8), stopRed); // octagon
    const signalPole = new PropInstances(new THREE.CylinderGeometry(0.035, 0.045, 1.3, 6).translate(0, 0.65, 0), pole);
    const signalHousing = new PropInstances(new THREE.BoxGeometry(0.13, 0.46, 0.13), housing);
    for (let node = 0; node < net.nodes.length; node++) {
      const signalised = traffic.signals?.isSignalised(node) ?? false;
      if (!signalised && !traffic.isStopSign(node)) continue;
      const c = net.nodes[node];
      for (const id of net.inLinks[node]) {
        // At a T-junction only the street that ends there has a stop sign.
        const stop = !signalised && traffic.mustStop(id);
        if (!signalised && !stop) continue;
        const link = net.links[id];
        const a = net.nodes[link.from];
        const dx = (c.x - a.x) / link.length;
        const dy = (c.y - a.y) / link.length;
        // Kerbside on the approach's right, just before the junction (metres, y-down).
        const half = (link.arterial ? 1.6 : 1.3) / 2 / WORLD_PER_M;
        const px = c.x - dx * (JUNCTION_RADIUS + 1) - dy * (half + 1.2);
        const py = c.y - dy * (JUNCTION_RADIUS + 1) + dx * (half + 1.2);
        const x = this.wx(px);
        const z = this.wz(py);
        // Stop line across the approach lane.
        const lx = this.wx(c.x - dx * JUNCTION_RADIUS - dy * (half / 2));
        const lz = this.wz(c.y - dy * JUNCTION_RADIUS + dx * (half / 2));
        const line = new THREE.PlaneGeometry(0.06, half * WORLD_PER_M * 0.95).rotateX(-Math.PI / 2);
        this.solid.add(line, white, lx, 0.27, lz, 0, -Math.atan2(dy, dx));
        if (stop) {
          stopPost.add(x, 0.25, z);
          // Octagon facing the oncoming cars.
          stopSign.add(x - dx * 0.02, 0.52, z - dy * 0.02, 0, Math.atan2(dx, dy));
          continue;
        }
        signalPole.add(x, 0, z);
        signalHousing.add(x, 1.42, z);
        // Lamps face the oncoming cars: red, yellow, green from the top.
        const fx = x - dx * 0.07;
        const fz = z - dy * 0.07;
        lampPos.push(new THREE.Vector3(fx, 1.57, fz), new THREE.Vector3(fx, 1.42, fz), new THREE.Vector3(fx, 1.27, fz));
        this.signals.push({ lane: id, light: null });
      }
    }
    for (const [p, cast] of [[stopPost, true], [stopSign, true], [signalPole, true], [signalHousing, true]] as const) if (p.count > 0) this.scene.add(p.build(this.solidMat, cast, true));
    // The lamps too, by cell; each signal's three lamps are recoloured where they ended up.
    const lamps = new PropInstances(new THREE.SphereGeometry(0.058, 8, 4), SIGNAL.redOff);
    for (const p of lampPos) lamps.add(p.x, p.y, p.z);
    this.scene.add(lamps.buildCells(new THREE.MeshBasicMaterial(), false, false, this.propCell()));
    this.signalLamps = lamps.where;
    for (const { mesh, at } of this.signalLamps) mesh.setColorAt(at, SIGNAL.redOff);
  }

  private syncSignals(): void {
    const plans = this.sim.traffic.signals;
    if (!plans) return;
    const changed = new Set<THREE.InstancedMesh>();
    const set = (k: number, c: THREE.Color) => {
      const { mesh, at } = this.signalLamps[k];
      mesh.setColorAt(at, c);
      changed.add(mesh);
    };
    this.signals.forEach((sg, i) => {
      const light = plans.light(sg.lane, this.sim.time);
      if (light === sg.light) return;
      sg.light = light;
      set(3 * i, light === 'red' ? SIGNAL.red : SIGNAL.redOff);
      set(3 * i + 1, light === 'yellow' ? SIGNAL.yellow : SIGNAL.yellowOff);
      set(3 * i + 2, light === 'green' ? SIGNAL.green : SIGNAL.greenOff);
    });
    for (const m of changed) m.instanceColor!.needsUpdate = true;
  }

  // Street tint follows the slower direction's mean speed relative to the limit.
  private syncCongestion(): void {
    const traffic = this.sim.traffic;
    const net = this.sim.grid.net;
    const colors = this.roads.geometry.attributes.color as THREE.BufferAttribute;
    for (const st of this.streets) {
      let ratio = 1;
      for (const id of st.links) {
        if (traffic.lanes[id].vehicles.length > 0 || traffic.isForcedJammed(id)) ratio = Math.min(ratio, traffic.linkMeanSpeed(id) / net.links[id].speedLimit);
      }
      const color = st.links.some((id) => traffic.isClosed(id))
        ? ROAD_COLORS.closed
        : ratio < 0.3 ? ROAD_COLORS.jammed : ratio < 0.6 ? ROAD_COLORS.slow : st.arterial ? ROAD_COLORS.arterial : ROAD_COLORS.local;
      this.tmpColor.setHex(color);
      for (let v = st.firstVertex; v < st.firstVertex + st.vertexCount; v++) {
        colors.setXYZ(v, this.tmpColor.r, this.tmpColor.g, this.tmpColor.b);
      }
    }
    colors.needsUpdate = true;
  }

  private coverageColor(t: number, out: THREE.Color): void {
    const stops = COVERAGE_STOPS;
    if (!(t < stops[stops.length - 1][0])) {
      out.setHex(stops[stops.length - 1][1]);
      return;
    }
    if (t <= stops[0][0]) {
      out.setHex(stops[0][1]);
      return;
    }
    let k = 1;
    while (t > stops[k][0]) k++;
    const f = (t - stops[k - 1][0]) / (stops[k][0] - stops[k - 1][0]);
    out.setHex(stops[k - 1][1]).lerp(new THREE.Color(stops[k][1]), f);
  }

  // Highlight the most recently assigned route so the cost proof is visible
  // in the same view as the traffic and congestion tinting.
  private syncRouteHighlight(): void {
    if (!this.routeHighlight) return;
    // A followed non-emergency vehicle shows its route here. Emergency routes use the
    // separate cyan overlay, while the yellow line remains reserved for proof/probe routes.
    let links: number[] | null = null;
    let key = '';
    const veh = this.followVeh;
    const followedProbe = this.followTrip !== null && this.sim.probeDecision?.tripId === this.followTrip;
    if (this.followTrip !== null && !followedProbe) {
      if (veh && this.sim.traffic.vehicles.has(veh) && !isEmergency(veh.trip.kind)) {
        links = veh.route.slice(veh.ri);
        key = `${veh.trip.id}:${veh.ri}:${veh.route.length}:${veh.route[veh.route.length - 1]}`;
      }
    }
    if (!links) {
      const decision = followedProbe ? this.sim.probeDecision : this.showDesireLines ? this.sim.proofRoute : null;
      if (decision) {
        links = decision.chosen.links;
        key = String(decision.tripId);
      }
    }
    if (!links) {
      this.routeHighlight.visible = false;
      this.highlightKey = '';
      return;
    }
    if (key === this.highlightKey) return;
    this.highlightKey = key;
    const points: number[] = [];
    for (const id of links) {
      const link = this.sim.grid.net.links[id];
      const a = this.sim.grid.net.nodes[link.from];
      const b = this.sim.grid.net.nodes[link.to];
      points.push(this.wx(a.x), 0, this.wz(a.y), this.wx(b.x), 0, this.wz(b.y));
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(points, 3));
    this.routeHighlight.geometry.dispose();
    this.routeHighlight.geometry = geometry;
    this.routeHighlight.visible = points.length > 0;
  }

  private syncProofCar(): void {
    if (!this.proofCar) return;
    const followedProbe = this.followTrip !== null && this.sim.probeDecision?.tripId === this.followTrip;
    const proofId = followedProbe ? this.followTrip : this.showDesireLines ? this.sim.proofRoute?.tripId : undefined;
    if (proofId === undefined) {
      this.proofCar.visible = false;
      return;
    }

    const vehicle = [...this.sim.traffic.vehicles].find((v) => v.trip.id === proofId);
    if (!vehicle) {
      this.proofCar.visible = false;
      return;
    }
    const p = this.sim.traffic.drawPose(vehicle);
    this.proofCar.position.set(this.wx(p.x), 0.275, this.wz(p.y)); // just above the road surface
    this.proofCar.rotation.y = -Math.atan2(p.hy, p.hx);
    this.proofCar.scale.setScalar(vehicle.len * WORLD_PER_M);
    this.proofCar.visible = true;
  }

  setEmergencyRoute(route: number[] | null): void {
    this.emergencyRoute = route;
  }

  private syncEmergencyRoute(): void {
    const key = this.emergencyRoute?.join(',') ?? '';
    if (key === this.emergencyRouteKey) return;
    this.emergencyRouteKey = key;
    const points: number[] = [];
    for (const id of this.emergencyRoute ?? []) {
      const link = this.sim.grid.net.links[id];
      const a = this.sim.grid.net.nodes[link.from];
      const b = this.sim.grid.net.nodes[link.to];
      points.push(this.wx(a.x), 0, this.wz(a.y), this.wx(b.x), 0, this.wz(b.y));
    }
    this.emergencyRouteHighlight.geometry.dispose();
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(points, 3));
    this.emergencyRouteHighlight.geometry = geometry;
    this.emergencyRouteHighlight.visible = points.length > 0;
  }

  // Fixed pool of OD arcs in one line batch, reused round-robin so busy peaks allocate
  // nothing. Additive blending: fading an arc's colour to black fades it out.
  private buildArcPool(): void {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(ARC_POOL * VERTS_PER_ARC * 3), 3));
    geo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(ARC_POOL * VERTS_PER_ARC * 3), 3));
    this.arcLines = new THREE.LineSegments(
      geo,
      // No fog: fog would tint faded (black) arcs toward the sky colour and leave them visible.
      new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, fog: false }),
    );
    this.arcLines.frustumCulled = false;
    this.scene.add(this.arcLines);
    for (let k = 0; k < ARC_POOL; k++) this.arcs.push({ rgb: [0, 0, 0], born: -Infinity });
  }

  addTrips(trips: Trip[], now: number): void {
    if (!this.showDesireLines) return;
    for (const t of trips) {
      const o = this.sim.zones[t.originZone];
      const d = this.sim.zones[t.destZone];
      const k = this.nextArc;
      const arc = this.arcs[k];
      this.nextArc = (this.nextArc + 1) % ARC_POOL;
      const pos = this.arcLines.geometry.attributes.position as THREE.BufferAttribute;
      const x0 = this.wx(o.cx);
      const z0 = this.wz(o.cy);
      const x1 = this.wx(d.cx);
      const z1 = this.wz(d.cy);
      const lift = 3 + 0.25 * Math.hypot(x1 - x0, z1 - z0);
      const setPoint = (v: number, s: number) =>
        pos.setXYZ(v, x0 + (x1 - x0) * s, 0.5 + lift * 4 * s * (1 - s), z0 + (z1 - z0) * s);
      for (let seg = 0; seg < SEGS_PER_ARC; seg++) {
        const v = k * VERTS_PER_ARC + seg * 2;
        setPoint(v, seg / SEGS_PER_ARC);
        setPoint(v + 1, (seg + 1) / SEGS_PER_ARC);
      }
      pos.needsUpdate = true;
      const c = new THREE.Color(ZONE_HEX[o.type]);
      arc.rgb = [c.r, c.g, c.b];
      arc.born = now;
    }
  }

  // Ground point under a screen point in sim metres, or null if off the map.
  private groundAt(clientX: number, clientY: number): { x: number; y: number } | null {
    const rect = this.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
    this.raycaster.setFromCamera(ndc, this.camera);
    const hit = new THREE.Vector3();
    if (!this.raycaster.ray.intersectPlane(this.ground, hit)) return null;
    const x = hit.x / WORLD_PER_M + this.sim.grid.width / 2;
    const y = hit.z / WORLD_PER_M + this.sim.grid.height / 2;
    const margin = this.sim.grid.opts.spacing / 2;
    if (x < -margin || y < -margin || x > this.sim.grid.width + margin || y > this.sim.grid.height + margin) return null;
    return { x, y };
  }

  // Nearest intersection under a screen point, or null if off the map.
  pickNode(clientX: number, clientY: number): number | null {
    const p = this.groundAt(clientX, clientY);
    return p ? nearestJunction(this.sim.grid.net, p.x, p.y) : null;
  }

  // Street under a screen point (one of its links), or null if none is within reach.
  pickLink(clientX: number, clientY: number): number | null {
    const p = this.groundAt(clientX, clientY);
    if (!p) return null;
    const { nodes, links } = this.sim.grid.net;
    let best: number | null = null;
    let bestD = 25; // m
    for (const link of links) {
      const a = nodes[link.from];
      const b = nodes[link.to];
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy)));
      const d = Math.hypot(a.x + t * dx - p.x, a.y + t * dy - p.y);
      if (d < bestD) [best, bestD] = [link.id, d];
    }
    return best;
  }

  // Lane under a screen point and how far along it, or null if no lane is within reach. With
  // `onLane`, the point is projected onto that lane instead (clamped to its ends).
  pickLane(clientX: number, clientY: number, onLane?: number): { link: number; pos: number } | null {
    const p = this.groundAt(clientX, clientY);
    if (!p) return null;
    const lanes = this.sim.traffic.lanes;
    let best: { link: number; pos: number } | null = null;
    let bestD = onLane === undefined ? 12 : Infinity; // m
    for (const lane of onLane === undefined ? lanes : [lanes[onLane]]) {
      const g = lane.geom;
      const pos = Math.max(0, Math.min(g.length, (p.x - g.x0) * g.dx + (p.y - g.y0) * g.dy));
      const d = Math.hypot(g.x0 + g.dx * pos - p.x, g.y0 + g.dy * pos - p.y);
      if (d < bestD) [best, bestD] = [{ link: lane.link.id, pos }, d];
    }
    return best;
  }

  // The site under a screen point that `accept` takes: the one whose lot it is on, or else the
  // nearest door within reach; null if none.
  pickSite(clientX: number, clientY: number, accept: (s: Site) => boolean): Site | null {
    const p = this.groundAt(clientX, clientY);
    if (!p) return null;
    let best: Site | null = null;
    let bestD = 20; // m
    for (const s of this.sim.sites) {
      if (!accept(s)) continue;
      const l = s.lot;
      if (p.x >= l.x0 && p.x <= l.x1 && p.y >= l.y0 && p.y <= l.y1) return s;
      const d = Math.hypot(s.door.x - p.x, s.door.y - p.y);
      if (d < bestD) [best, bestD] = [s, d];
    }
    return best;
  }

  // A translucent box over a site's lot (station placement); null removes it.
  setSiteHighlight(site: Site | null, ok = true): void {
    if (this.siteHighlight) {
      this.scene.remove(this.siteHighlight);
      this.siteHighlight.geometry.dispose();
      (this.siteHighlight.material as THREE.Material).dispose();
      this.siteHighlight = null;
    }
    if (!site) return;
    const q = this.lotArea(site);
    const h = 4 * FLOOR;
    const m = new THREE.Mesh(
      new THREE.BoxGeometry(q.x1 - q.x0, h, q.z1 - q.z0),
      new THREE.MeshBasicMaterial({ color: ok ? 0x4fd1ff : 0xff5a5a, transparent: true, opacity: 0.3, depthWrite: false }),
    );
    m.position.set(q.x, h / 2, q.z);
    this.siteHighlight = m;
    this.scene.add(m);
  }

  // A strip over part of a lane: the stretch a lane closure being placed would close.
  setLanePreview(link: number | null, from = 0, to = 0): void {
    if (this.lanePreview) {
      this.scene.remove(this.lanePreview);
      this.lanePreview.geometry.dispose();
      (this.lanePreview.material as THREE.Material).dispose();
      this.lanePreview = null;
    }
    if (link === null) return;
    const g = this.sim.traffic.lanes[link].geom;
    const a = Math.min(from, to);
    const len = Math.max(1, Math.abs(to - from));
    const mid = g.pose(a + len / 2);
    const m = new THREE.Mesh(
      new THREE.BoxGeometry(len * WORLD_PER_M, 0.02, 3 * WORLD_PER_M),
      new THREE.MeshBasicMaterial({ color: INCIDENT_HEX.lane, transparent: true, opacity: 0.6, depthTest: false }),
    );
    m.position.set(this.wx(mid.x), 0.3, this.wz(mid.y));
    m.rotation.y = -Math.atan2(g.dy, g.dx);
    m.renderOrder = 9;
    this.lanePreview = m;
    this.scene.add(m);
  }

  // Markers for the placed incidents. A new one grows in over INCIDENT_FADE_MS and a cleared one
  // shrinks away; their lamps, flares and smoke run in `effects`.
  private syncIncidents(now: number): void {
    const live = new Set<number>();
    for (const inc of this.sim.incidents) {
      live.add(inc.id);
      if (!this.incidentMarkers.has(inc.id)) {
        const g = this.incidentMarker(inc);
        this.incidentGroup.add(g);
        this.incidentMarkers.set(inc.id, { g, born: now, gone: -1 });
        this.incidentEffects(inc, g);
      }
    }
    for (const [id, m] of this.incidentMarkers) {
      if (!live.has(id) && m.gone < 0) {
        m.gone = now;
        this.effects.clear(`inc:${id}`);
      }
      const grow = Math.min(1, (now - m.born) / INCIDENT_FADE_MS);
      const shrink = m.gone < 0 ? 1 : 1 - (now - m.gone) / INCIDENT_FADE_MS;
      if (shrink <= 0) {
        this.incidentGroup.remove(m.g);
        m.g.traverse((o) => {
          // Car Kit parts share the kit's geometry and material, which stay.
          if ((o instanceof THREE.Mesh || o instanceof THREE.Sprite) && !o.userData.kit) {
            if (o instanceof THREE.Mesh) o.geometry.dispose(); // sprites share three's quad
            (o.material as THREE.Material).dispose();
          }
        });
        this.incidentMarkers.delete(id);
        continue;
      }
      m.g.scale.setScalar(Math.max(0.001, ease(Math.min(grow, shrink))));
      // The pin is for city zoom; close up it would stand in front of the scene.
      const pin = m.g.getObjectByName('pin');
      if (pin) pin.visible = this.camera.position.distanceTo(m.g.position) > BEACON_NEAR;
    }
    this.effects.update();
  }

  // Lamps, flares and smoke for an incident's marker, found by the names incidentMarker gives.
  private incidentEffects(inc: Incident, g: THREE.Group): void {
    const id = `inc:${inc.id}`;
    const named = (prefix: string) => {
      const out: (THREE.Mesh | THREE.Sprite)[] = [];
      g.traverse((o) => {
        if ((o instanceof THREE.Mesh || o instanceof THREE.Sprite) && o.name.startsWith(prefix)) out.push(o);
      });
      return out;
    };
    const mats = (meshes: (THREE.Mesh | THREE.Sprite)[]) => meshes.map((m) => m.material as THREE.MeshBasicMaterial);
    // Hazard lights blink together; the arrow board lights in sequence; barrier lamps alternate.
    this.effects.flash(`${id}:hazard`, mats(named('hazard')), 0xffb21a, 0x4a3008, 900, 450);
    this.effects.flash(`${id}:hazardGlow`, mats(named('glowHazard')), 0xffa018, 0x000000, 900, 450);
    this.effects.flash(`${id}:beacon`, mats(named('beacon')), 0xfff1c2, 0x6a4a10, 800, 400);
    this.effects.flash(`${id}:arrow`, mats(named('arrow')), 0xffc23a, 0x2a1e08, 1200, 700, 140);
    const lamps = named('lamp');
    this.effects.flash(`${id}:lampA`, mats(lamps.filter((_, k) => k % 2 === 0)), 0xff3a2a, 0x3a0a08, 1000, 500);
    this.effects.flash(`${id}:lampB`, mats(lamps.filter((_, k) => k % 2 === 1)), 0xff3a2a, 0x3a0a08, 1000, 500, 0, 500);
    this.effects.flicker(`${id}:flare`, named('flare'));
    g.updateMatrixWorld(true);
    const smoke = named('smoke')[0];
    if (smoke) this.effects.emit(id, 'smoke', smoke.getWorldPosition(new THREE.Vector3()), { rate: 7, size: 0.4 });
    // A few sparks and a wisp of smoke off each burning flare.
    named('flareTip').forEach((f, k) => {
      const at = f.getWorldPosition(new THREE.Vector3());
      this.effects.emit(`${id}:spark${k}`, 'flame', at, { rate: 8, size: 0.06 });
      this.effects.emit(`${id}:fume${k}`, 'smoke', at, { rate: 1.5, size: 0.12 });
    });
  }

  private glowTex: THREE.Texture | null = null;
  private sideways = new Map<number, { off: number; t: number; a: number; seen: number }>();
  private glowTexture(): THREE.Texture {
    return (this.glowTex ??= radialGlow());
  }

  // A crashed Car Kit car in an incident scene (`parent` is in metres): knocked askew and dipped
  // at the damaged end, one front wheel off, hazard lamps flashing on the model's own lamps.
  private kitWreck(parent: THREE.Object3D, kit: KenneyKit, model: KenneyVehicle, color: number, x: number, z: number, rot: number, seed: number): THREE.Group {
    const car = new THREE.Group();
    car.position.set(x, 0, z);
    car.rotation.y = rot;
    car.scale.setScalar(1 / WORLD_PER_M); // the model is in world units
    parent.add(car);
    const body = new THREE.InstancedMesh(model.body, kit.material, 1);
    body.setMatrixAt(0, new THREE.Matrix4().makeRotationFromEuler(new THREE.Euler(0.03, 0, rot > 0 ? -0.05 : 0.06)));
    body.setColorAt(0, new THREE.Color(color));
    body.castShadow = true;
    body.userData.kit = true;
    car.add(body);
    const lost = seed % 2 === 1; // which front wheel came off
    for (const slot of model.slots) {
      if (slot.front && slot.right === lost) continue;
      const w = new THREE.Mesh(slot.right ? model.wheelR : model.wheelL, kit.material);
      w.position.set(slot.x, slot.y, slot.z);
      if (slot.front) w.rotation.y = lost ? 0.35 : -0.35;
      w.userData.kit = true;
      car.add(w);
    }
    const a = model.anchors;
    for (const end of [a.front, a.rear]) {
      for (const side of [-1, 1]) {
        const lamp = new THREE.Mesh(new THREE.BoxGeometry(0.02, 0.03, 0.05), new THREE.MeshBasicMaterial({ color: 0x4a3008 }));
        lamp.name = 'hazard';
        lamp.position.set(end.x + Math.sign(end.x) * 0.004, end.y, side * a.side);
        car.add(lamp);
        const sp = new THREE.Sprite(
          new THREE.SpriteMaterial({ map: this.glowTexture(), color: 0x000000, blending: THREE.AdditiveBlending, transparent: true, depthWrite: false }),
        );
        sp.name = 'glowHazard';
        sp.position.copy(lamp.position);
        sp.scale.setScalar(0.16);
        car.add(sp);
      }
    }
    return car;
  }

  private incidentMarker(inc: Incident): THREE.Group {
    const net = this.sim.grid.net;
    const link = net.links[inc.links[0]];
    const a = net.nodes[link.from];
    const b = net.nodes[link.to];
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    const g = new THREE.Group();
    // On the road surface, like the cars: a road closure at the street's middle, an accident or
    // lane closure at the middle of its stretch, on that lane.
    const at = inc.lane === null ? { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } : this.sim.traffic.lanes[inc.lane].geom.pose((inc.from + inc.to) / 2);
    g.position.set(this.wx(at.x), 0.26, this.wz(at.y));
    g.rotation.y = -Math.atan2(b.y - a.y, b.x - a.x);
    // Scene details in metres: x along the traffic, z across it to the right, origin at the middle
    // of the street (road closure) or of the blocked lane's stretch.
    const local = new THREE.Group();
    local.scale.setScalar(WORLD_PER_M);
    g.add(local);
    const mat = (color: number) => new THREE.MeshStandardMaterial({ color, roughness: 0.6 });
    const box = (w: number, h: number, d: number, color: number, x: number, y: number, z: number, rot = 0) => {
      const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat(color));
      m.position.set(x, y + h / 2, z);
      m.rotation.y = rot;
      local.add(m);
    };
    // Cones, beacons and wrecks are drawn 1.5x, like the slightly oversized cars, so they read.
    // With the vehicle models on, cones, debris and wrecks come from the Car Kit instead.
    const kit = this.vehicleStyle === 'models' ? this.kit : null;
    const prop = (name: PropName, x: number, z: number, rot = 0, size = 1) => {
      const geo = kit?.props.get(name);
      if (!geo) return null;
      const m = new THREE.Mesh(geo, kit!.material);
      m.position.set(x, 0, z);
      m.rotation.y = rot;
      m.scale.setScalar(size / WORLD_PER_M); // the kit is in world units; `local` is in metres
      m.userData.kit = true;
      m.castShadow = true;
      local.add(m);
      return m;
    };
    const cone = (x: number, z: number) => {
      if (prop('cone', x, z, x * 1.7, 1.3)) return;
      const m = new THREE.Mesh(new THREE.ConeGeometry(0.6, 1.65, 10), mat(0xff7a1a));
      m.position.set(x, 0.85, z);
      local.add(m);
    };
    // A soft additive glow (a lamp's light), named so `effects` can flash or flicker it.
    const glow = (name: string, color: number, size: number, x: number, y: number, z: number) => {
      const sp = new THREE.Sprite(
        new THREE.SpriteMaterial({ map: this.glowTexture(), color, blending: THREE.AdditiveBlending, transparent: true, depthWrite: false }),
      );
      sp.name = name;
      sp.position.set(x, y, z);
      sp.scale.setScalar(size);
      local.add(sp);
      return sp;
    };
    // A lamp (switched by `effects`), found later by its name: beacon, hazard, arrow or lamp.
    const lamp = (name: string, geometry: THREE.BufferGeometry, x: number, y: number, z: number, parent: THREE.Object3D = local) => {
      const s = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ color: 0x333333 }));
      s.name = name;
      s.position.set(x, y, z);
      parent.add(s);
      return s;
    };
    const stretch = inc.to - inc.from;
    if (inc.kind === 'accident') {
      // Two cars at an angle in the lane with their hazard lights on, smoke from the front one,
      // debris on the road, flares and cones tapering in behind them.
      const wreck = (color: number, x: number, z: number, rot: number, kind: VehicleKind = 'sedan') => {
        const model = kit?.vehicles.get(kind);
        if (model) return this.kitWreck(local, kit!, model, color, x, z, rot, inc.id);
        const car = new THREE.Group();
        car.position.set(x, 0.2, z);
        car.rotation.y = rot;
        local.add(car);
        const m = new THREE.Mesh(new THREE.BoxGeometry(6.7, 1.3, 2.9), mat(color));
        m.position.y = 0.65;
        const cab = new THREE.Mesh(new THREE.BoxGeometry(3.4, 0.9, 2.6), mat(0x2a3038));
        cab.position.set(-0.3, 1.75, 0);
        car.add(m, cab);
        for (const end of [-3.4, 3.4]) for (const side of [-1.1, 1.1]) lamp('hazard', new THREE.BoxGeometry(0.2, 0.35, 0.5), end, 0.9, side, car);
        return car;
      };
      // Paint for the two cars from the usual mix, and their types, fixed per incident.
      const rng = mulberry32(inc.id * 7919);
      const paint = () => vehiclePaint({ id: Math.floor(rng() * 1e6) } as Trip, 'sedan', this.tmpColor).getHex();
      const kinds: VehicleKind[] = ['sedan', 'hatchback', 'suv', 'van'];
      const pick = () => kinds[Math.floor(rng() * kinds.length)];
      // The rear car ran into the front one: both knocked askew, the front one turned further.
      wreck(kit ? paint() : 0xe8e8e8, -2.6, 0.3, 0.35, pick());
      wreck(kit ? paint() : 0x8a1c1c, 2.8, -0.4, -0.55, pick());
      // Where the smoke comes from: between the cars, off the rear one's crumpled bonnet.
      const smoke = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial({ visible: false }));
      smoke.name = 'smoke';
      smoke.position.set(-0.4, 1.3, 0.6);
      local.add(smoke);
      if (!kit) lamp('beacon', new THREE.SphereGeometry(0.9, 10, 8), -2.5, 3.4, 0.2);
      // Debris between and around the cars: bumper, door, a tyre, panels, a spoiler.
      const debris: PropName[] = ['debris-bumper', 'debris-door', 'debris-tire', 'debris-plate-a', 'debris-spoiler-a', 'debris-plate-a'];
      for (const [k, name] of debris.entries()) {
        const x = -0.8 + rng() * 4.5;
        const z = -2 + rng() * 3.6;
        if (!prop(name, x, z, rng() * Math.PI * 2)) box(0.4 + rng() * 0.9, 0.12, 0.3 + rng() * 0.6, k % 3 === 0 ? 0x8a1c1c : 0x2b2f36, x, 0, z, rng() * Math.PI);
      }
      // Broken glass: small pale chips on the road.
      for (let k = 0; k < 10; k++) box(0.15, 0.03, 0.12, 0xbfd4e0, -0.5 + rng() * 3, 0, -1.4 + rng() * 2.6, rng() * Math.PI);
      // A taper of cones from the kerb out round the cars, with road flares between them.
      const back = -stretch / 2 - 2;
      for (let k = 0; k < 5; k++) cone(back - 3.2 * k, -1.6 + 0.75 * k);
      for (const k of [0, 1, 2]) {
        const x = back - 1.6 - 3.2 * k;
        const z = -0.8 + 0.75 * k;
        // A flare: a red stick on the road, a flickering glow over it, and light pooled round it.
        box(0.5, 0.08, 0.08, 0xc8241a, x, 0, z, 0.6 + k);
        const tip = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial({ visible: false }));
        tip.name = 'flareTip';
        tip.position.set(x + 0.2, 0.1, z);
        local.add(tip);
        glow('flare', 0xff4a1e, 1.6, x + 0.2, 0.25, z);
        const pool = new THREE.Mesh(
          new THREE.CircleGeometry(2.6, 20).rotateX(-Math.PI / 2),
          new THREE.MeshBasicMaterial({ map: this.glowTexture(), color: 0xc8301a, blending: THREE.AdditiveBlending, transparent: true, depthWrite: false }),
        );
        pool.name = 'flare';
        pool.position.set(x, 0.04, z);
        local.add(pool);
      }
    } else if (inc.kind === 'lane') {
      // Cones along the lane's inner edge, tapering in from the kerb, and an arrow board whose
      // lamps light in sequence towards the open lane.
      const n = Math.max(2, Math.round(stretch / 6));
      for (let k = 0; k <= n; k++) cone(-stretch / 2 + (k * stretch) / n, -1.6);
      for (const k of [1, 2]) cone(-stretch / 2 - 3 * k, -1.6 + 1.3 * k);
      const bx = -stretch / 2 - 9;
      box(0.3, 2.2, 3.2, 0x1c1c1c, bx, 0.6, 0.6);
      box(0.25, 0.6, 0.25, 0x444444, bx, 0, 0.6);
      // An arrow pointing left (towards -z, the open lane): a shaft then the head.
      const dot = new THREE.BoxGeometry(0.12, 0.32, 0.32);
      for (const [z, y] of [[1.7, 1.7], [1.2, 1.7], [0.7, 1.7], [0.2, 1.7], [-0.3, 1.7], [0.2, 2.2], [0.2, 1.2], [-0.3, 1.95], [-0.3, 1.45]] as const) {
        lamp('arrow', dot, bx - 0.2, y, z);
      }
      lamp('beacon', new THREE.SphereGeometry(0.6, 10, 8), bx, 3.3, 0.6);
    } else {
      // Red and white barriers across the street at both ends, with red lamps flashing in turn.
      for (const x of [-len / 2 + 14, len / 2 - 14]) {
        box(0.5, 0.45, 9, 0xd8d8d8, x, 0.7, 0);
        box(0.5, 0.45, 9, 0xc82828, x, 1.15, 0);
        for (const z of [-4.2, 4.2]) box(0.3, 1.6, 0.3, 0x444444, x, 0, z);
        for (const z of [-3.6, -1.2, 1.2, 3.6]) lamp('lamp', new THREE.SphereGeometry(0.3, 8, 6), x, 1.85, z);
      }
    }
    // A pin above, drawn over buildings so it reads from city zoom.
    const pin = new THREE.Mesh(
      mergeGeometries([new THREE.CylinderGeometry(0.1, 0.1, 5, 8).translate(0, 2.5, 0).toNonIndexed(), new THREE.OctahedronGeometry(1.1).translate(0, 6, 0)])!,
      new THREE.MeshBasicMaterial({ color: INCIDENT_HEX[inc.kind], depthTest: false }),
    );
    pin.renderOrder = 10;
    pin.name = 'pin';
    g.add(pin);
    return g;
  }

  // Swing the camera over an incident's street, keeping the current viewing angle.
  focusIncident(inc: Incident): void {
    const net = this.sim.grid.net;
    const link = net.links[inc.links[0]];
    const a = net.nodes[link.from];
    const b = net.nodes[link.to];
    this.focusPoint((a.x + b.x) / 2, (a.y + b.y) / 2);
  }

  // Swing the camera over a map point (m), keeping the current viewing angle.
  focusPoint(x: number, y: number): void {
    this.follow(null);
    const target = new THREE.Vector3(this.wx(x), 0, this.wz(y));
    // Steep and high enough to see the street between downtown towers.
    const theta = new THREE.Spherical().setFromVector3(this.camera.position.clone().sub(this.controls.target)).theta;
    this.controls.target.copy(target);
    this.camera.position.setFromSpherical(new THREE.Spherical(55, 0.42, theta)).add(target);
  }

  private buildTags(): void {
    const parent = this.container.parentElement!;
    const make = (cls: string) => {
      const el = document.createElement('div');
      el.className = `tag ${cls}`;
      el.hidden = true;
      parent.appendChild(el);
      return el;
    };
    this.tags = { start: make('tag-start'), end: make('tag-end'), car: make('tag-car') };
    this.tags.start.textContent = 'Start';
    this.tags.end.textContent = 'Destination';
  }

  // Where a map point (m), `lift` world units above the ground, is on the map, in px from the
  // map's top left; `ahead` is false when it is behind the camera (x and y are then mirrored).
  screenPoint(x: number, y: number, lift = 0): { x: number; y: number; ahead: boolean } {
    const v = this.tagV.set(this.wx(x), lift, this.wz(y)).project(this.camera);
    return {
      x: ((v.x + 1) / 2) * this.container.clientWidth,
      y: ((1 - v.y) / 2) * this.container.clientHeight,
      ahead: v.z < 1,
    };
  }

  // Pin a label above a world point; hidden when the point is behind the camera or off screen.
  private placeTag(el: HTMLDivElement, x: number, y: number, z: number): void {
    const v = this.tagV.set(x, y, z).project(this.camera);
    const onScreen = v.z < 1 && Math.abs(v.x) < 1.05 && Math.abs(v.y) < 1.05;
    el.hidden = !onScreen;
    if (!onScreen) return;
    const sx = this.container.offsetLeft + ((v.x + 1) / 2) * this.container.clientWidth;
    const sy = this.container.offsetTop + ((1 - v.y) / 2) * this.container.clientHeight;
    el.style.transform = `translate(${sx.toFixed(1)}px, ${sy.toFixed(1)}px) translate(-50%, -100%)`;
  }

  // Start/destination labels on the pins, and a live distance/ETA label under the probe car.
  private syncTags(): void {
    const [from, to] = this.pinNodes;
    [this.tags.start, this.tags.end].forEach((el, k) => {
      const node = k === 0 ? from : to;
      if (node === null) {
        el.hidden = true;
        return;
      }
      const n = this.sim.grid.net.nodes[node];
      this.placeTag(el, this.wx(n.x), 5.4, this.wz(n.y));
    });
    const veh = this.followVeh;
    if (this.followTrip === null || !veh || !this.sim.traffic.vehicles.has(veh)) {
      this.tags.car.hidden = true;
      return;
    }
    const traffic = this.sim.traffic;
    const net = this.sim.grid.net;
    const lane = traffic.lanes[veh.route[veh.ri]];
    const onLane = veh.conn ? 0 : Math.max(0, lane.geom.length - veh.pos);
    const rest = veh.route.slice(veh.ri + 1);
    let metres = onLane;
    for (const id of rest) metres += net.links[id].length;
    const eta = onLane / Math.max(1, traffic.linkMeanSpeed(lane.link.id)) + this.sim.router.pathCost(rest);
    const clock = (sec: number) => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}`;
    const text = `${this.followLabel} · ${(metres / 1000).toFixed(1)} km left · ETA ${clock(eta)} · ${clock(this.sim.time - veh.departTime)} elapsed`;
    if (this.tags.car.textContent !== text) this.tags.car.textContent = text;
    // Under the car on screen: anchored below the lowest corner of its footprint.
    const p = traffic.drawPose(veh);
    const half = veh.len / 2;
    const side = CAR_WIDTH / 2;
    let lowest = -Infinity;
    let onScreen = true;
    for (const [a, b] of [[half, side], [half, -side], [-half, side], [-half, -side]]) {
      const v = this.tagV.set(this.wx(p.x + p.hx * a - p.hy * b), 0.26, this.wz(p.y + p.hy * a + p.hx * b)).project(this.camera);
      if (v.z >= 1 || Math.abs(v.x) > 1.05 || Math.abs(v.y) > 1.05) onScreen = false;
      lowest = Math.max(lowest, ((1 - v.y) / 2) * this.container.clientHeight);
    }
    const c = this.tagV.set(this.wx(p.x), 0.26, this.wz(p.y)).project(this.camera);
    const el = this.tags.car;
    el.hidden = !onScreen;
    if (!onScreen) return;
    const sx = this.container.offsetLeft + ((c.x + 1) / 2) * this.container.clientWidth;
    const sy = this.container.offsetTop + lowest + 14;
    el.style.transform = `translate(${sx.toFixed(1)}px, ${sy.toFixed(1)}px) translate(-50%, 0)`;
  }

  setProbePins(from: number | null, to: number | null): void {
    this.pinNodes = [from, to];
    [from, to].forEach((node, k) => {
      const pin = this.probePins[k];
      pin.visible = node !== null;
      if (node === null) return;
      const n = this.sim.grid.net.nodes[node];
      pin.position.set(this.wx(n.x), 0, this.wz(n.y));
    });
  }

  // Keep the camera on one trip's vehicle until it arrives; null stops following. `label` heads
  // the tag under the car.
  follow(tripId: number | null, label = 'PROBE'): void {
    this.followTrip = tripId;
    this.followLabel = label;
    this.followVeh = null;
    this.followSeen = false;
    // Orbit about the car only: no panning away from it, no drift after a drag.
    this.controls.enablePan = tripId === null;
    this.controls.enableDamping = tripId === null;
  }

  get following(): boolean {
    return this.followTrip !== null;
  }

  get followedTrip(): number | null {
    return this.followTrip;
  }

  // Call scenes (W12): units parked at the address with their lights going; a fire burning from
  // the moment the call comes in, with a hose and water once an engine is there; police tape at a
  // crime scene. `scenes` is the full current list; anything missing from it is cleared.
  setScenes(scenes: CallScene[]): void {
    const live = new Set<string>();
    for (const sc of scenes) {
      const id = `scene:${sc.id}`;
      live.add(id);
      const key = `${sc.burning}|${sc.units.join(',')}|${this.vehicleStyle}`;
      const old = this.scenes.get(id);
      if (old?.key === key) continue;
      if (old) this.dropScene(id, old.g);
      const g = this.buildScene(id, sc);
      this.scenes.set(id, { key, g });
      this.scene.add(g);
    }
    for (const [id, sc] of this.scenes) if (!live.has(id)) this.dropScene(id, sc.g);
  }

  private dropScene(id: string, g: THREE.Group): void {
    this.effects.clear(id);
    this.scene.remove(g);
    g.traverse((o) => {
      if ((o instanceof THREE.Mesh || o instanceof THREE.Sprite) && !o.userData.kit) {
        if (o instanceof THREE.Mesh) o.geometry.dispose();
        (o.material as THREE.Material).dispose();
      }
    });
    this.scenes.delete(id);
  }

  // The building on a site's lot: the City Kit slot nearest the lot's middle, if there is one.
  private buildingAt(site: Site): { x: number; z: number; h: number; w: number } {
    const q = this.area(site.lot);
    const cx = (q.x0 + q.x1) / 2;
    const cz = (q.z0 + q.z1) / 2;
    let best: BuildingSlot | null = null;
    for (const sl of this.kitSlots.get(site.zone) ?? []) {
      if (sl.x < q.x0 || sl.x > q.x1 || sl.z < q.z0 || sl.z > q.z1) continue;
      if (!best || Math.hypot(sl.x - cx, sl.z - cz) < Math.hypot(best.x - cx, best.z - cz)) best = sl;
    }
    return best ? { x: best.x, z: best.z, h: best.h, w: Math.min(best.w, best.d) } : { x: cx, z: cz, h: 2 * FLOOR, w: Math.min(q.x1 - q.x0, q.z1 - q.z0) * 0.5 };
  }

  private buildScene(id: string, sc: CallScene): THREE.Group {
    const g = new THREE.Group();
    const M = WORLD_PER_M;
    const site = sc.site;
    // Along the street (ax, az) and out from the lot towards it (nx, nz), world axes.
    const [nx, nz] = { n: [0, -1], s: [0, 1], w: [-1, 0], e: [1, 0] }[site.front];
    const [ax, az] = [-nz, nx];
    const door = { x: this.wx(site.door.x), z: this.wz(site.door.y) };
    const y = PAVE_TOP;
    const building = this.buildingAt(site);
    // Units: parked on the pavement in front of the door, side by side along the street.
    const kit = this.vehicleStyle === 'models' ? this.kit : null;
    const parked: THREE.Vector3[] = [];
    sc.units.forEach((kind, k) => {
      const off = (k - (sc.units.length - 1) / 2) * 8 * M;
      const px = door.x + nx * 3.2 * M + ax * off;
      const pz = door.z + nz * 3.2 * M + az * off;
      const car = new THREE.Group();
      car.position.set(px, y, pz);
      car.rotation.y = -Math.atan2(az, ax); // facing along the street
      g.add(car);
      parked.push(car.position.clone());
      const model = kit?.vehicles.get(kind);
      let top = 0.3;
      if (model) {
        const body = new THREE.Mesh(model.body, kit!.material);
        body.userData.kit = true;
        body.castShadow = true;
        car.add(body);
        for (const slot of model.slots) {
          const w = new THREE.Mesh(slot.right ? model.wheelR : model.wheelL, kit!.material);
          w.position.set(slot.x, slot.y, slot.z);
          w.userData.kit = true;
          car.add(w);
        }
        top = model.top;
      } else {
        const body = new THREE.Mesh(this.fleet.get(kind)!.classic.body, this.bodyMat);
        body.userData.kit = true;
        car.add(body);
      }
      // Roof lights: red one side, blue the other, flashing in turn.
      for (const [side, color, name] of [[-1, 0xff2a2a, 'sceneA'], [1, 0x2a6bff, 'sceneB']] as const) {
        const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: this.glowTexture(), color, blending: THREE.AdditiveBlending, transparent: true, depthWrite: false }));
        sp.name = name;
        sp.position.set(0, top + 0.03, side * 0.07);
        sp.scale.setScalar(0.32);
        car.add(sp);
        (sp.material as THREE.SpriteMaterial).userData.on = color;
      }
    });
    const named = (n: string) => {
      const out: THREE.SpriteMaterial[] = [];
      g.traverse((o) => o instanceof THREE.Sprite && o.name === n && out.push(o.material as THREE.SpriteMaterial));
      return out;
    };
    this.effects.flash(`${id}:a`, named('sceneA'), 0xff2a2a, 0x000000, 600, 220);
    this.effects.flash(`${id}:b`, named('sceneB'), 0x2a6bff, 0x000000, 600, 220, 0, 300);
    // Fire: flames from the windows and roof, thick smoke above; a hose and water once an engine is there.
    if (sc.kind === 'fire' && sc.burning) {
      const top = new THREE.Vector3(building.x, y + building.h * 0.85, building.z);
      for (let k = 0; k < 3; k++) {
        const at = top.clone().add(new THREE.Vector3((k - 1) * building.w * 0.25, -k * building.h * 0.2, 0));
        this.effects.emit(`${id}:flame${k}`, 'flame', at, { rate: 34, size: 0.7 });
      }
      this.effects.emit(`${id}:smoke`, 'smoke', top.clone().setY(y + building.h + 0.3), { rate: 10, size: 1.1 });
      const engine = sc.units.indexOf('fire');
      if (engine >= 0) {
        const from = parked[engine].clone().setY(y + 0.03);
        const to = new THREE.Vector3(door.x - nx * 1.5 * M, y + 0.03, door.z - nz * 1.5 * M);
        const mid = from.clone().lerp(to, 0.5).add(new THREE.Vector3(ax, 0, az).multiplyScalar(1.2 * M));
        const hose = new THREE.Mesh(
          new THREE.TubeGeometry(new THREE.CatmullRomCurve3([from, mid, to]), 24, 0.012, 6),
          new THREE.MeshStandardMaterial({ color: 0xd8c27a, roughness: 0.8 }),
        );
        g.add(hose);
        // The jet: from the nozzle at the door, up and onto the burning floors.
        const nozzle = to.clone().setY(y + 0.12);
        const aim = new THREE.Vector3(building.x - nozzle.x, 0, building.z - nozzle.z);
        const dist = Math.max(0.5, aim.length());
        const rise = building.h * 0.7;
        const tFlight = 0.9;
        const dir = aim.normalize().multiplyScalar(dist / tFlight).setY(rise / tFlight + (1.4 * tFlight) / 2);
        this.effects.emit(`${id}:water`, 'water', nozzle, { rate: 70, size: 0.07, dir });
      }
    }
    // Crime: police tape round the front of the lot, from post to post.
    if (sc.kind === 'crime' && sc.units.includes('police')) {
      // A cordon on the pavement in front of the door, round the police car, open on the lot side.
      const out = 5 * M;
      const half = Math.max(7, sc.units.length * 4.5) * M;
      const inner = -1 * M;
      const corners = [
        [door.x + ax * half + nx * inner, door.z + az * half + nz * inner],
        [door.x + ax * half + nx * out, door.z + az * half + nz * out],
        [door.x - ax * half + nx * out, door.z - az * half + nz * out],
        [door.x - ax * half + nx * inner, door.z - az * half + nz * inner],
      ];
      const post = new THREE.MeshStandardMaterial({ color: 0x3a3f45 });
      const tape = new THREE.MeshStandardMaterial({ color: 0xf2c21a, side: THREE.DoubleSide, emissive: 0x3a2e00 });
      corners.forEach(([x, z]) => {
        const m = new THREE.Mesh(new THREE.CylinderGeometry(0.012, 0.014, 1.3 * M, 6), post);
        m.position.set(x, y + 0.65 * M, z);
        g.add(m);
      });
      for (let k = 0; k < 3; k++) {
        const [x0, z0] = corners[k];
        const [x1, z1] = corners[k + 1];
        const len = Math.hypot(x1 - x0, z1 - z0);
        // Drawn a little wide (like the cones) so it reads from street view.
        const m = new THREE.Mesh(new THREE.PlaneGeometry(len, 0.22 * M), tape);
        m.position.set((x0 + x1) / 2, y + 1.1 * M, (z0 + z1) / 2);
        m.rotation.y = -Math.atan2(z1 - z0, x1 - x0);
        g.add(m);
      }
    }
    return g;
  }

  // For the traffic sound: moving cars near the camera (louder nearer and faster), and how many close
  // by are stuck in a queue. Far above the city it fades to nothing.
  trafficSound(): { level: number; wet: boolean; stuck: number } {
    const cam = this.camera.position;
    const cx = cam.x / WORLD_PER_M + this.sim.grid.width / 2;
    const cy = cam.z / WORLD_PER_M + this.sim.grid.height / 2;
    const ch = cam.y / WORLD_PER_M;
    let level = 0;
    let stuck = 0;
    for (const v of this.sim.traffic.vehicles) {
      const p = this.sim.traffic.drawPose(v);
      const d2 = (p.x - cx) ** 2 + (p.y - cy) ** 2 + ch * ch;
      if (d2 > 400 * 400) continue;
      level += (0.35 + Math.min(1, v.v / 14)) * (900 / (900 + d2)); // full weight within ~30 m
      if (v.v < 0.5 && d2 < 120 * 120) stuck++;
    }
    return { level: Math.sqrt(level) * 0.35, wet: this.weatherNow === 'rain', stuck };
  }

  // For the ambient sound: the wind, and birdsong by day with the camera low over the city.
  ambience(): { wind: number; birds: number } {
    const low = THREE.MathUtils.clamp(1 - (this.camera.position.y - 20) / 100, 0, 1);
    const day = 1 - this.sky.night;
    return { wind: wind.strength.value, birds: this.weatherNow === 'rain' ? 0 : day * low };
  }

  // Breeze, birds and clouds, on real time: the wind blows harder in rain and drops in fog.
  private syncNature(): void {
    const now = performance.now();
    const dt = Math.min(0.1, (now - this.lastNatureMs) / 1000);
    this.lastNatureMs = now;
    wind.time.value = now / 1000;
    this.trees?.update(this.camera.position);
    const w = this.weatherNow;
    wind.strength.value += ((w === 'rain' ? 1.25 : w === 'fog' ? 0.2 : 0.55) - wind.strength.value) * 0.02;
    if (this.quality === 'high') this.birds.update(dt, this.sky.night + (w === 'rain' ? 0.7 : 0));
    this.sky.cloudLight(this.cloudLight);
    this.clouds.update(this.cloudLight, w === 'rain' ? 1 : w === 'fog' ? 0.8 : 0.45, 0.8 + 2.2 * wind.strength.value);
  }

  // Weather: an overcast sky and fog, wet roads and falling rain round the camera.
  private weatherNow: Weather = 'clear';
  setWeather(w: Weather): void {
    this.weatherNow = w;
    if (this.life) this.life.raining = w === 'rain';
    this.sky.overcastTarget = w === 'clear' ? 0 : w === 'rain' ? 0.8 : 0.55;
    this.sky.fogTarget = w === 'fog' ? 0.01 : w === 'rain' ? 0.004 : BASE_FOG;
    const roads = this.roads.material as THREE.MeshStandardMaterial;
    roads.roughness = w === 'rain' ? 0.38 : 0.9; // wet asphalt shines
    roads.metalness = w === 'rain' ? 0.15 : 0;
    if (w === 'rain' && !this.rain) this.buildRain();
    if (this.rain) this.rain.visible = w === 'rain';
  }

  // Rain drops: short slanted streaks in a box that follows the camera's target.
  private buildRain(): void {
    const N = 5000;
    const pos = new Float32Array(N * 6);
    this.rainVel = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      const x = (Math.random() - 0.5) * RAIN_BOX;
      const y = Math.random() * RAIN_HEIGHT;
      const z = (Math.random() - 0.5) * RAIN_BOX;
      pos.set([x, y, z, x + 0.06, y + 0.7, z + 0.03], i * 6);
      this.rainVel[i] = 24 + Math.random() * 8; // world units a second
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3).setUsage(THREE.DynamicDrawUsage));
    this.rain = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: 0xaebfd0, transparent: true, opacity: 0.45, depthWrite: false }));
    this.rain.frustumCulled = false;
    this.scene.add(this.rain);
  }

  private syncRain(): void {
    const now = performance.now();
    const dt = Math.min(0.1, (now - this.lastRainMs) / 1000);
    this.lastRainMs = now;
    if (!this.rain?.visible) return;
    const t = this.controls.target;
    this.rain.position.set(t.x, 0, t.z);
    const pos = this.rain.geometry.attributes.position as THREE.BufferAttribute;
    const a = pos.array as Float32Array;
    for (let i = 0; i < this.rainVel.length; i++) {
      const k = i * 6;
      let y = a[k + 1] - this.rainVel[i] * dt;
      if (y < 0) y += RAIN_HEIGHT;
      a[k + 1] = y;
      a[k + 4] = y + 0.7;
    }
    pos.needsUpdate = true;
  }

  // Bus lines (L): each line's route both ways in its colour, its stops, and a pin over each bus.
  get showBusLines(): boolean {
    return this.busOverlay?.visible ?? false;
  }

  set showBusLines(on: boolean) {
    if (on && !this.busOverlay) this.buildBusOverlay();
    if (this.busOverlay) this.busOverlay.visible = on;
    if (this.busPins) this.busPins.visible = on;
  }

  private buildBusOverlay(): void {
    const traffic = this.sim.traffic;
    const routes = new StaticBatch();
    const stops = new StaticBatch();
    const white = new THREE.Color(0xf4f4f4);
    const y = 0.285;
    // A flat strip from (x0, z0) to (x1, z1), world units.
    const strip = (x0: number, z0: number, x1: number, z1: number, color: THREE.Color) => {
      const len = Math.hypot(x1 - x0, z1 - z0);
      if (len < 1e-3) return;
      routes.add(new THREE.PlaneGeometry(len, 0.3).rotateX(-Math.PI / 2), color, (x0 + x1) / 2, y, (z0 + z1) / 2, 0, -Math.atan2(z1 - z0, x1 - x0));
    };
    this.sim.busLines.forEach((line, k) => {
      const color = new THREE.Color(BUS_LINE_HEX[k % BUS_LINE_HEX.length]);
      for (const d of [0, 1] as const) {
        let prev: { x: number; z: number } | null = null;
        for (const link of line.routes[d]) {
          const g = traffic.lanes[link].geom;
          const a = { x: this.wx(g.x0), z: this.wz(g.y0) };
          const b = { x: this.wx(g.x0 + g.dx * g.length), z: this.wz(g.y0 + g.dy * g.length) };
          if (prev) strip(prev.x, prev.z, a.x, a.z, color); // across the junction
          strip(a.x, a.z, b.x, b.z, color);
          prev = b;
        }
        for (const stop of line.stops[d]) {
          const p = traffic.lanes[stop.link].geom.pose(Math.max(0, stop.pos - 6));
          stops.add(new THREE.CylinderGeometry(0.3, 0.3, 0.02, 16), white, this.wx(p.x), y + 0.01, this.wz(p.y));
          stops.add(new THREE.CylinderGeometry(0.2, 0.2, 0.02, 16), color, this.wx(p.x), y + 0.02, this.wz(p.y));
        }
      }
    });
    const mat = new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.85, depthWrite: false });
    const group = new THREE.Group();
    group.add(routes.build(mat, false, false), stops.build(new THREE.MeshBasicMaterial({ vertexColors: true }), false, false));
    group.renderOrder = 3;
    this.busOverlay = group;
    this.scene.add(group);
    // Pins over the buses: a downward cone in the line's colour.
    const pin = new THREE.ConeGeometry(0.32, 0.8, 10).rotateX(Math.PI);
    this.busPins = new THREE.InstancedMesh(pin, new THREE.MeshBasicMaterial(), 64);
    this.busPins.count = 0;
    this.busPins.frustumCulled = false;
    this.scene.add(this.busPins);
  }

  private syncBusPins(): void {
    const pins = this.busPins;
    if (!pins || !pins.visible) return;
    let n = 0;
    const bob = 0.15 * Math.sin(performance.now() / 300);
    for (const v of this.sim.traffic.vehicles) {
      if (v.trip.kind !== 'bus' || n >= 64) continue;
      const at = this.sim.busLineOf(v.trip);
      const p = this.sim.traffic.drawPose(v);
      this.tmp.position.set(this.wx(p.x), 0, this.wz(p.y));
      // Bigger and higher further away, so every bus stays easy to spot from city zoom.
      const k = THREE.MathUtils.clamp(this.camera.position.distanceTo(this.tmp.position) / 30, 1, 4);
      this.tmp.position.y = (1.9 + bob) * k;
      this.tmp.rotation.set(0, 0, 0);
      this.tmp.scale.setScalar(k);
      this.tmp.updateMatrix();
      pins.setMatrixAt(n, this.tmp.matrix);
      pins.setColorAt(n, this.tmpColor.setHex(BUS_LINE_HEX[(at?.line ?? 0) % BUS_LINE_HEX.length]));
      n++;
    }
    pins.count = n;
    pins.instanceMatrix.needsUpdate = true;
    if (pins.instanceColor) pins.instanceColor.needsUpdate = true;
  }

  // The car under a screen point that `accept` takes, or null if none is within reach.
  pickVehicle(clientX: number, clientY: number, accept: (v: Vehicle) => boolean): Vehicle | null {
    const p = this.groundAt(clientX, clientY);
    if (!p) return null;
    let best: Vehicle | null = null;
    let bestD = 14; // m
    for (const v of this.sim.traffic.vehicles) {
      if (!accept(v)) continue;
      const q = this.sim.traffic.drawPose(v);
      const d = Math.hypot(q.x - p.x, q.y - p.y);
      if (d < bestD) [best, bestD] = [v, d];
    }
    return best;
  }

  // The unit with its siren on nearest the camera, and how far away it is (m), for siren audio.
  nearestSiren(): { kind: EmergencyKind; dist: number } | null {
    const cx = this.camera.position.x / WORLD_PER_M + this.sim.grid.width / 2;
    const cy = this.camera.position.z / WORLD_PER_M + this.sim.grid.height / 2;
    const ch = this.camera.position.y / WORLD_PER_M;
    let best: { kind: EmergencyKind; dist: number } | null = null;
    for (const v of this.sim.traffic.vehicles) {
      if (!v.siren) continue;
      const q = this.sim.traffic.drawPose(v);
      const d = Math.hypot(q.x - cx, q.y - cy, ch);
      if (!best || d < best.dist) best = { kind: v.trip.kind as EmergencyKind, dist: d };
    }
    return best;
  }

  // Shade the city by coverage time (seconds per junction); null hides the shading.
  setCoverage(times: Float64Array | null): void {
    if (!times) {
      if (this.coverageMesh) this.coverageMesh.visible = false;
      return;
    }
    if (!this.coverageMesh) this.coverageMesh = this.buildCoverageMesh();
    const col = this.coverageMesh.geometry.attributes.color as THREE.BufferAttribute;
    for (let n = 0; n < times.length; n++) {
      this.coverageColor(times[n], this.tmpColor);
      col.setXYZ(n, this.tmpColor.r, this.tmpColor.g, this.tmpColor.b);
    }
    col.needsUpdate = true;
    this.coverageMesh.visible = true;
  }

  // One vertex per junction (they form a rows x cols grid), one quad per block, just above the
  // road surface so buildings stand out of it.
  private buildCoverageMesh(): THREE.Mesh {
    const { net, opts, nodeAt } = this.sim.grid;
    const pos = new Float32Array(net.nodes.length * 3);
    net.nodes.forEach((n, k) => pos.set([this.wx(n.x), 0.29, this.wz(n.y)], k * 3));
    const index: number[] = [];
    for (let r = 0; r + 1 < opts.rows; r++) {
      for (let c = 0; c + 1 < opts.cols; c++) {
        const a = nodeAt(r, c);
        const b = nodeAt(r, c + 1);
        const d = nodeAt(r + 1, c);
        const e = nodeAt(r + 1, c + 1);
        index.push(a, d, b, b, d, e);
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(net.nodes.length * 3), 3));
    geo.setIndex(index);
    const mesh = new THREE.Mesh(
      geo,
      new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.55, depthWrite: false, side: THREE.DoubleSide }),
    );
    mesh.renderOrder = 2;
    this.scene.add(mesh);
    return mesh;
  }

  private syncBoids(): void {
    this.boidsLines.visible = this.showBoids;
    if (!this.showBoids) return;
    const traffic = this.sim.traffic;
    const pos = this.boidsLines.geometry.attributes.position as THREE.BufferAttribute;
    const col = this.boidsLines.geometry.attributes.color as THREE.BufferAttribute;
    const c = this.tmpColor;
    let n = 0;
    const line = (x0: number, y0: number, x1: number, y1: number, hex: number) => {
      if (n + 2 > MAX_BOID_VERTS) return;
      c.setHex(hex);
      pos.setXYZ(n, this.wx(x0), 0.6, this.wz(y0));
      col.setXYZ(n++, c.r, c.g, c.b);
      pos.setXYZ(n, this.wx(x1), 0.6, this.wz(y1));
      col.setXYZ(n++, c.r, c.g, c.b);
    };
    for (const v of traffic.vehicles) {
      if (v.siren) {
        // Where cars ahead make way: the unit's route up to the yield range, with end ticks.
        for (const [id, a, b] of traffic.yieldReach(v)) {
          const g = traffic.lanes[id].geom;
          const p = g.pose(a);
          const q = g.pose(b);
          line(p.x, p.y, q.x, q.y, 0x4fd1ff);
          line(q.x - q.hy * 2.5, q.y + q.hx * 2.5, q.x + q.hy * 2.5, q.y - q.hx * 2.5, 0x4fd1ff);
        }
        continue;
      }
      if (!v.yielding && v.shift === 0) continue;
      // Steering arrow: out to the shoulder while pulling over, back into the lane once clear.
      const p = traffic.drawPose(v);
      const side = v.yielding ? 1 : -1;
      const ox = p.x - p.hy * v.shift * SHOULDER_M;
      const oy = p.y + p.hx * v.shift * SHOULDER_M;
      const dx = p.hx * 2 - p.hy * side * 5;
      const dy = p.hy * 2 + p.hx * side * 5;
      const tx = ox + dx;
      const ty = oy + dy;
      const hex = v.yielding ? 0xffb020 : 0x5be37d;
      line(ox, oy, tx, ty, hex);
      for (const s of [-1, 1]) {
        const a = Math.atan2(dy, dx) + Math.PI + s * 0.5;
        line(tx, ty, tx + Math.cos(a) * 2, ty + Math.sin(a) * 2, hex);
      }
    }
    // Junctions held for a unit.
    for (const node of traffic.preemptedNodes) {
      const q = this.sim.grid.net.nodes[node];
      const r = JUNCTION_RADIUS + 3;
      for (let k = 0; k < 20; k++) {
        const a0 = (k / 20) * 2 * Math.PI;
        const a1 = ((k + 1) / 20) * 2 * Math.PI;
        line(q.x + r * Math.cos(a0), q.y + r * Math.sin(a0), q.x + r * Math.cos(a1), q.y + r * Math.sin(a1), 0xff4fd8);
      }
    }
    this.boidsLines.geometry.setDrawRange(0, n);
    pos.needsUpdate = true;
    col.needsUpdate = true;
  }

  private syncFollow(): void {
    if (this.followTrip === null) return;
    if (!this.followVeh || !this.sim.traffic.vehicles.has(this.followVeh)) {
      this.followVeh = null;
      for (const v of this.sim.traffic.vehicles) if (v.trip.id === this.followTrip) this.followVeh = v;
      if (!this.followVeh) {
        // Not on the road yet (waiting to depart, or turning round), or already arrived.
        if (this.followSeen && !this.sim.traffic.isWaiting(this.followTrip)) {
          const tripId = this.followTrip;
          this.follow(null);
          if (tripId !== null) this.onFollowEnd?.(tripId);
        }
        return;
      }
    }
    const p = this.sim.traffic.drawPose(this.followVeh);
    const target = new THREE.Vector3(this.wx(p.x), 0.3, this.wz(p.y));
    const behind = Math.atan2(-p.hx, -p.hy); // azimuth of the point behind the car (world x, z)
    const c = this.chase;
    const now = performance.now();
    const dt = Math.min(0.1, (now - (c.frame || now)) / 1000);
    c.frame = now;
    if (!this.followSeen) {
      c.heading = behind;
      c.look = 0;
      c.pitch = 1.05;
      c.dist = 16;
      this.followSeen = true;
    }
    if (c.dragging) {
      // The user is orbiting: carry the camera along with the car and leave the angle to them.
      this.camera.position.add(target.clone().sub(this.controls.target));
      this.controls.target.copy(target);
      return;
    }
    // Turn with the car smoothly, so junction turns sweep rather than snap.
    c.heading = wrapAngle(c.heading + wrapAngle(behind - c.heading) * Math.min(1, 4 * dt));
    if (now - c.released > 1500) c.look *= 1 - Math.min(1, 2 * dt);
    this.controls.target.copy(target);
    this.camera.position.setFromSpherical(new THREE.Spherical(c.dist, c.pitch, c.heading + c.look)).add(target);
  }

  // Sky and lights follow the sim clock: windows, street lamps and headlights come on at dusk.
  private syncDaylight(): void {
    this.sky.update(hourOf(this.sim.time), this.camera);
    const night = this.sky.night;
    this.facadeMat.emissiveIntensity = 0.04 + 0.9 * night;
    // Darkness for the lamps' switches: night, or a dark rain sky by day.
    this.lampDark.value = Math.max(night, this.weatherNow === 'rain' ? 0.32 : this.weatherNow === 'fog' ? 0.26 : 0);
    this.lampPoolMat.color.setScalar(0.32 * (0.45 + 0.55 * night)); // pools show less against daylight
    this.lampPools.visible = this.lampDark.value > 0.2;
    this.carLightMat.color.setScalar(night);
    for (const m of this.carLights) m.visible = night > 0.02;
  }

  render(now: number): void {
    const arcColors = this.arcLines.geometry.attributes.color as THREE.BufferAttribute;
    let arcsChanged = false;
    let arcsLive = false;
    this.arcs.forEach((arc, k) => {
      if (arc.born === -Infinity) return;
      const age = now - arc.born;
      const fade = age >= ARC_LIFE_MS || !this.showDesireLines ? 0 : 0.7 * (1 - age / ARC_LIFE_MS);
      if (fade === 0) arc.born = -Infinity;
      else arcsLive = true;
      for (let v = k * VERTS_PER_ARC; v < (k + 1) * VERTS_PER_ARC; v++) {
        arcColors.setXYZ(v, arc.rgb[0] * fade, arc.rgb[1] * fade, arc.rgb[2] * fade);
      }
      arcsChanged = true;
    });
    if (arcsChanged) arcColors.needsUpdate = true;
    this.arcLines.visible = arcsLive;
    this.syncCars();
    this.syncDaylight();
    this.syncRouteHighlight();
    this.syncEmergencyRoute();
    this.syncProofCar();
    this.syncFollow();
    this.syncSignals();
    this.syncIncidents(now);
    this.syncBusPins();
    this.syncRain();
    this.syncNature();
    this.life?.update(hourOf(this.sim.time), this.camera.position);
    if (this.kitBuildings?.group.visible) this.kitBuildings.update(this.camera.position);
    this.syncBoids();
    this.syncTags();
    if (now - this.lastCongestion > CONGESTION_REFRESH_MS) {
      this.lastCongestion = now;
      this.syncCongestion();
    }
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
  }
}
