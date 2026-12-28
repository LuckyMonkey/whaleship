import * as THREE from "three";
import { noPlayer, Session, Simulation as CoreSimulation } from "@purrnet/cheetah";
import { Simulation as ThreeSimulation } from "@purrnet/three";
import { game } from "../game/game.js";
import { Aim, FINISHED, Fleet, Game, LOBBY, PLAYING } from "./game.js";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const enemyBoard = $("enemy-board");
const ownBoard = $("own-board");
const message = $("message");
const connection = $("connection");
const turnPill = $("turn-pill");
const roundTitle = $("round-title");
const readyButton = $("ready-fleet") as HTMLButtonElement;
const shareButton = $("copy-invite") as HTMLButtonElement;
const joinInput = $("join-code") as HTMLInputElement;
const SERVER_CONFIG = "/whaleship/api/cheetah-config";

const enemyCells: HTMLButtonElement[] = [];
const ownCells: HTMLButtonElement[] = [];
let currentGame: Game | undefined;
let seat = -1;
let selectedCell = -1;
let simulation: any;
let renderer: THREE.WebGLRenderer | undefined;
let scene: THREE.Scene | undefined;
let camera: THREE.PerspectiveCamera | undefined;
let serverRoom = "";
let room = "";

function setMessage(text: string) { message.textContent = text; }

function makeBoard(host: HTMLElement, list: HTMLButtonElement[], enemy: boolean) {
  host.classList.toggle("enemy", enemy);
  for (let cell = 0; cell < 100; cell++) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "cell";
    button.setAttribute("aria-label", (enemy ? "Enemy cell " : "Your cell ") + (cell + 1));
    if (enemy) button.addEventListener("click", () => {
      const state = currentGame;
      if (state && state.phase === PLAYING && seat === state.turn) {
        const aim = simulation.entities(Aim).find((candidate: Aim & { isOwner: boolean }) => candidate.isOwner) as Aim | undefined;
        aim?.select(cell);
      }
    });
    host.append(button);
    list.push(button);
  }
}
makeBoard(enemyBoard, enemyCells, true);
makeBoard(ownBoard, ownCells, false);

function createFleet(): number[] {
  const lengths = [5, 4, 3, 3, 2];
  const occupied = new Set<number>();
  const result: number[] = [];
  for (const length of lengths) {
    let placed = false;
    while (!placed) {
      const row = crypto.getRandomValues(new Uint32Array(1))[0] % 10;
      const col = crypto.getRandomValues(new Uint32Array(1))[0] % 10;
      const horizontal = crypto.getRandomValues(new Uint32Array(1))[0] % 2 === 0;
      if (horizontal && col + length > 10) continue;
      if (!horizontal && row + length > 10) continue;
      const cells: number[] = [];
      for (let part = 0; part < length; part++) {
        cells.push((row + (horizontal ? 0 : part)) * 10 + col + (horizontal ? part : 0));
      }
      if (cells.some(cell => occupied.has(cell))) continue;
      for (const cell of cells) { occupied.add(cell); result.push(cell); }
      placed = true;
    }
  }
  return result;
}

function renderBoard(buttons: HTMLButtonElement[], shots: number[], ships: number[], incoming: boolean) {
  const shipCells = new Set(ships);
  for (let cell = 0; cell < buttons.length; cell++) {
    const value = shots[cell] || 0;
    const button = buttons[cell];
    button.className = "cell";
    button.textContent = "";
    if (!incoming && cell === selectedCell) { button.classList.add("selected"); button.textContent = "◎"; }
    if (incoming && shipCells.has(cell) && value === 0) {
      button.classList.add("ship");
      button.textContent = "▰";
    } else if (value === 1) {
      button.classList.add(incoming ? "incoming-miss" : "miss");
      button.textContent = "·";
    } else if (value === 2) {
      button.classList.add("hit");
      button.textContent = "×";
    }
    button.disabled = !incoming && (value !== 0 || !currentGame || currentGame.phase !== PLAYING || seat !== currentGame.turn);
    if (incoming) button.disabled = true;
  }
}

function updateGame() {
  const state = simulation.entities(Game)[0] as Game | undefined;
  currentGame = state;
  if (!state) {
    seat = -1;
    roundTitle.textContent = "Waiting for the match to start";
    turnPill.textContent = "not in a room";
    readyButton.disabled = true;
    ($("fire-shot") as HTMLButtonElement).disabled = true;
    selectedCell = -1;
    renderBoard(enemyCells, [], [], false);
    renderBoard(ownCells, [], [], true);
    return;
  }

  const player = simulation.status.player;
  seat = state.player0 === player ? 0 : state.player1 === player ? 1 : -1;
  const ownFleet = simulation.entities(Fleet).find((fleet: Fleet & { isOwner: boolean }) => fleet.isOwner) as Fleet | undefined;
  const privateShips = ownFleet?.cells || [];
  const sent = ownFleet?.ready || false;
  const ownAim = simulation.entities(Aim).find((candidate: Aim & { isOwner: boolean }) => candidate.isOwner) as Aim | undefined;
  selectedCell = ownAim?.cell ?? -1;
  const myReady = seat === 0 ? state.ready0 : seat === 1 ? state.ready1 : false;
  const myShots = seat === 0 ? state.shots0 : state.shots1;
  const theirShots = seat === 0 ? state.shots1 : state.shots0;

  room = simulation.status.room || room;
  connection.textContent = simulation.status.state === "connected" ? "● connected" : simulation.status.state;
  shareButton.disabled = !room;
  readyButton.disabled = seat < 0 || sent || state.phase !== LOBBY;
  const fireButton = $("fire-shot") as HTMLButtonElement;
  fireButton.disabled = state.phase !== PLAYING || seat !== state.turn || selectedCell < 0;
  renderBoard(enemyCells, myShots || [], [], false);
  renderBoard(ownCells, theirShots || [], privateShips, true);

  if (state.phase === LOBBY) {
    roundTitle.textContent = state.player1 === noPlayer ? "Waiting for another captain" : "Place your fleets";
    turnPill.textContent = myReady ? "fleet sealed" : "lobby";
    setMessage(myReady ? "Your fleet is sealed. Waiting for the other captain." : "Seal your randomized fleet when you are ready.");
  } else if (state.phase === PLAYING) {
    roundTitle.textContent = "Turn " + (state.turn + 1);
    turnPill.textContent = state.turn === seat ? "your turn" : "opponent's turn";
    setMessage(state.turn === seat ? "Choose one square in enemy waters." : "Your opponent is choosing a square.");
  } else if (state.phase === FINISHED) {
    roundTitle.textContent = state.winner === seat ? "You sank their stack." : "Your fleet was sunk.";
    turnPill.textContent = "match complete";
    setMessage(state.winner === seat ? "Victory. Share the room if you want to replay." : "The match is over. Create another room to play again.");
  }
}

function installScene() {
  const canvas = $("ocean") as HTMLCanvasElement;
  const nextScene = new THREE.Scene();
  nextScene.background = new THREE.Color("#061521");
  nextScene.add(new THREE.HemisphereLight(0xb9ecff, 0x071923, 2.2));
  const key = new THREE.DirectionalLight(0x8bdff4, 2.4);
  key.position.set(-4, 8, 6);
  nextScene.add(key);
  const sea = new THREE.Mesh(
    new THREE.PlaneGeometry(18, 18),
    new THREE.MeshStandardMaterial({ color: "#0a4058", metalness: 0.1, roughness: 0.43 }),
  );
  sea.rotation.x = -Math.PI / 2;
  sea.position.y = -0.25;
  nextScene.add(sea);
  const nextCamera = new THREE.PerspectiveCamera(38, 1, 0.1, 60);
  nextCamera.position.set(9, 9, 11);
  nextCamera.lookAt(0, 0, 0);
  const nextRenderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true });
  nextRenderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
  const resize = () => {
    const width = canvas.clientWidth || window.innerWidth;
    const height = canvas.clientHeight || window.innerHeight;
    nextRenderer.setSize(width, height, false);
    nextCamera.aspect = width / height;
    nextCamera.updateProjectionMatrix();
  };
  window.addEventListener("resize", resize);
  resize();
  renderer = nextRenderer;
  scene = nextScene;
  camera = nextCamera;
  return { scene: nextScene, canvas };
}

async function joinRoom(code: string) {
  const value = code.trim();
  if (!value) { setMessage("Paste a room code or invite first."); return; }
  setMessage("Joining the room…");
  const result = await Session.join(value);
  if (!result.ok) { setMessage(result.message || "Could not join that room."); return; }
  room = result.room || simulation.status.room || "";
  setMessage("Joined. Your fleet is private; seal it when ready.");
}

async function connect() {
  try {
    const response = await fetch(SERVER_CONFIG, { cache: "no-store" });
    if (response.ok) {
      const config = await response.json();
      serverRoom = config.room || "";
    }
  } catch {}
  if (serverRoom) {
    connection.textContent = "● Cheetah harbor ready";
    setMessage("Create a match to open a private room, or join an invite code.");
  } else {
    connection.textContent = "○ harbor not configured";
    setMessage("The Cheetah address is not configured on this deployment yet.");
  }

  try {
    try {
      const view = installScene();
      simulation = await ThreeSimulation.load(game, { scene: view.scene, canvas: view.canvas, hosting: "dedicated-server" });
      simulation.models(Game, () => {
        const group = new THREE.Group();
        const whale = new THREE.Mesh(
          new THREE.SphereGeometry(1.25, 16, 10),
          new THREE.MeshStandardMaterial({ color: "#4db4cf", roughness: 0.55 }),
        );
        whale.scale.set(1.45, 0.55, 0.72);
        whale.position.y = 0.3;
        group.add(whale);
        return group;
      });
    } catch (error) {
      console.warn("Three.js view unavailable; using Cheetah simulation without the ocean view.", error);
      simulation = await CoreSimulation.load(game, { hosting: "dedicated-server" });
    }

    Session.onRoomChanged(nextRoom => {
      room = nextRoom || "";
      shareButton.disabled = !room;
    });
    Session.onDisconnected(({ message: reasonText }) => {
      setMessage(reasonText || "Disconnected from the Cheetah server.");
    });

    const loop = () => {
      simulation.frame();
      updateGame();
      if (renderer && scene && camera) renderer.render(scene, camera);
      else window.requestAnimationFrame(loop);
    };
    if (renderer) renderer.setAnimationLoop(loop);
    else window.requestAnimationFrame(loop);

    const incoming = new URLSearchParams(window.location.search).get("join");
    if (incoming) {
      joinInput.value = incoming;
      await joinRoom(incoming);
    }
  } catch (error) {
    console.error(error);
    connection.textContent = "○ client failed";
    setMessage("Cheetah could not start in this browser. Reload to reconnect.");
  }
}

async function createMatch() {
  if (!serverRoom) { setMessage("The Cheetah harbor has no public server address configured."); return; }
  setMessage("Opening a new dedicated room…");
  const baseRoom = serverRoom.endsWith("/") ? serverRoom.slice(0, -1) : serverRoom;
  const result = await Session.join(baseRoom + "/0");
  if (!result.ok) { setMessage(result.message || "The harbor refused the new room."); return; }
  room = result.room || simulation.status.room || "";
  setMessage(room ? "Room ready. Copy the invite and wait for your captain." : "Room opened. Waiting for the room code.");
}

async function copyInvite() {
  const currentRoom = room || simulation?.status.room || "";
  if (!currentRoom) return;
  const invite = new URL(window.location.href);
  invite.search = "";
  invite.searchParams.set("join", currentRoom);
  try {
    await navigator.clipboard.writeText(invite.toString());
    setMessage("Invite copied. Send it to the other captain.");
  } catch {
    joinInput.value = currentRoom;
    joinInput.focus();
    joinInput.select();
    setMessage("Copy this room code from the field.");
  }
}

$("new-match").addEventListener("click", () => { void createMatch(); });
$("fire-shot").addEventListener("click", () => {
  if (!currentGame || selectedCell < 0) return;
  currentGame.fire(selectedCell);
  const aim = simulation.entities(Aim).find((candidate: Aim & { isOwner: boolean }) => candidate.isOwner) as Aim | undefined;
  aim?.clear();
});
$("join-match").addEventListener("click", () => { void joinRoom(joinInput.value); });
joinInput.addEventListener("keydown", event => { if (event.key === "Enter") void joinRoom(joinInput.value); });
shareButton.addEventListener("click", () => { void copyInvite(); });
readyButton.addEventListener("click", () => {
  const fleet = simulation?.entities(Fleet).find((candidate: Fleet & { isOwner: boolean }) => candidate.isOwner) as Fleet | undefined;
  if (!fleet) { setMessage("Your private fleet is not ready yet. Wait a moment and try again."); return; }
  fleet.submitFleet(createFleet());
  setMessage("Sending your private fleet to the server…");
});

void connect();
