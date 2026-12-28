import {
  Audience, command, Events, noPlayer, on, secret, Simulated, Visibility, withOwnership,
  type i32, type PlayerID, type Sender,
} from "@purrnet/cheetah";

export const LOBBY: i32 = 0;
export const PLAYING: i32 = 1;
export const FINISHED: i32 = 2;
const BOARD_CELLS: i32 = 100;
const FLEET_LENGTHS: i32[] = [5, 4, 3, 3, 2];

function contains(cells: i32[], target: i32): boolean {
  for (let index = 0; index < cells.length; index++) if (cells[index] === target) return true;
  return false;
}

function legalFleet(cells: i32[]): boolean {
  if (cells.length !== 17) return false;
  const used: i32[] = [];
  let offset = 0;
  for (let ship = 0; ship < FLEET_LENGTHS.length; ship++) {
    const length = FLEET_LENGTHS[ship];
    const first = cells[offset];
    const second = cells[offset + 1];
    if (first < 0 || first >= BOARD_CELLS || second < 0 || second >= BOARD_CELLS) return false;
    const horizontal = Math.floor(first / 10) === Math.floor(second / 10);
    const vertical = first % 10 === second % 10;
    if (horizontal === vertical) return false;
    if (horizontal && first % 10 + length > 10) return false;
    if (vertical && Math.floor(first / 10) + length > 10) return false;
    const step = horizontal ? 1 : 10;
    for (let part = 0; part < length; part++) {
      const cell = cells[offset + part];
      if (cell !== first + part * step || cell < 0 || cell >= BOARD_CELLS || contains(used, cell)) return false;
      used.push(cell);
    }
    offset += length;
  }
  return true;
}

export class Aim extends Simulated {
  cell: i32 = -1;

  @on(Events.Spawned)
  hideAimFromRival() {
    Visibility.setComponent(this, Aim, Audience.only(this.owner));
  }

  @command @withOwnership
  select(cell: i32) {
    if (cell >= 0 && cell < BOARD_CELLS) this.cell = cell;
  }

  @command @withOwnership
  clear() { this.cell = -1; }
}

export class Fleet extends Simulated {
  cells: i32[] = [];
  hits: i32[] = [];
  ready = false;

  @on(Events.Spawned)
  hideFromRival() {
    Visibility.setComponent(this, Fleet, Audience.only(this.owner));
  }

  @command @withOwnership @secret
  submitFleet(cells: i32[]) {
    if (this.ready || !legalFleet(cells)) return;
    this.cells = cells;
    this.hits = [];
    this.ready = true;
    const game = Game.findAll()[0];
    if (!game) return;
    if (this.owner === game.player0) game.ready0 = true;
    if (this.owner === game.player1) game.ready1 = true;
    if (game.ready0 && game.ready1) {
      game.phase = PLAYING;
      game.turn = 0;
    }
  }
}

export class Game extends Simulated {
  player0: PlayerID = noPlayer;
  player1: PlayerID = noPlayer;
  ready0 = false;
  ready1 = false;
  phase: i32 = LOBBY;
  turn: i32 = 0;
  winner: i32 = -1;
  shots0: i32[] = [];
  shots1: i32[] = [];

  @on(Events.Started)
  static create() {
    if (Game.findAll().length === 0) Game.spawn({});
  }

  @on(Events.Spawned)
  initializeBoards() {
    for (let cell = 0; cell < BOARD_CELLS; cell++) {
      this.shots0.push(0);
      this.shots1.push(0);
    }
  }

  @on(Events.PlayerJoined)
  static assignSeat(event: Events.PlayerJoined) {
    const game = Game.findAll()[0];
    if (!game || game.player0 === event.player || game.player1 === event.player) return;
    if (game.player0 === noPlayer) {
      game.player0 = event.player;
      Aim.spawn({ owner: event.player });
      Fleet.spawn({ owner: event.player });
      return;
    }
    if (game.player1 === noPlayer) {
      game.player1 = event.player;
      Aim.spawn({ owner: event.player });
      Fleet.spawn({ owner: event.player });
    }
  }

  @command @secret
  fire(cell: i32, sender?: Sender) {
    if (sender === undefined || this.phase !== PLAYING || cell < 0 || cell >= BOARD_CELLS) return;
    const seat = sender === this.player0 ? 0 : sender === this.player1 ? 1 : -1;
    if (seat < 0 || seat !== this.turn) return;
    const shots = seat === 0 ? this.shots0 : this.shots1;
    if (shots[cell] !== 0) return;
    const target = seat === 0 ? this.player1 : this.player0;
    let targetFleet: Fleet | undefined;
    for (const fleet of Fleet.findAll()) if (fleet.owner === target) targetFleet = fleet;
    if (!targetFleet || !targetFleet.ready) return;
    const hit = contains(targetFleet.cells, cell);
    shots[cell] = hit ? 2 : 1;
    if (hit && !contains(targetFleet.hits, cell)) targetFleet.hits.push(cell);
    if (targetFleet.hits.length >= targetFleet.cells.length) {
      this.winner = seat;
      this.phase = FINISHED;
      return;
    }
    this.turn = 1 - seat;
  }
}
