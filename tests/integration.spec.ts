import type { Bridge } from '@kazie/event-bridge-client'
import { MemoryHub } from '@kazie/event-bridge-client/memory'
import { afterEach, describe, expect, it, vi } from 'vitest'
import sample from '../boards/sample.json'
import { validateBoard, type Board } from '@/content/schema'
import { HostController, hostStorageKey } from '@/game/hostController'
import { ClientController } from '@/game/clientController'
import { DEFAULT_SETTINGS } from '@/game/settings'
import { encode, MessageSchema, PROTOCOL_VERSION, type Message } from '@/net/protocol'
import { roomTopic } from '@/game/roomCode'
import { MemoryStorage, flush } from '@/dev/memoryStorage'

const result = validateBoard(sample)
if (!result.ok) throw new Error('sample board invalid')
const board: Board = result.board

const stops: (() => void)[] = []
/** The existing races are played on the emoji pad, with a short lockout to keep tests quick. */
const EMOJI_LOCKOUT = 250
const EMOJI = { buzzStyle: 'emoji', lockoutMs: EMOJI_LOCKOUT, roundIntro: false } as const
afterEach(() => stops.splice(0).forEach((fn) => fn()))

function setup(hostStorage = new MemoryStorage()) {
  const hub = new MemoryHub()
  const clients: Bridge[] = []
  const connect = () => {
    const client = hub.createClient()
    vi.spyOn(client, 'publish')
    clients.push(client)
    stops.push(() => client.close())
    return client
  }
  const host = new HostController({ bridge: connect(), roomCode: 'ROOM', storage: hostStorage })
  host.start()
  stops.push(() => host.stop())
  const player = (n: number) => {
    let i = 0
    const c = new ClientController({
      bridge: connect(),
      roomCode: 'ROOM',
      role: 'player',
      storage: new MemoryStorage(),
      createId: () => `p${n}-${i++}`,
    })
    c.start()
    stops.push(() => c.stop())
    return c
  }
  const tv = () => {
    const c = new ClientController({ bridge: connect(), roomCode: 'ROOM', role: 'board' })
    c.start()
    stops.push(() => c.stop())
    return c
  }
  return { hub, clients, host, player, tv, connect, hostStorage }
}

describe('host and players over the bridge', () => {
  it('joins, races buzzers, judges and syncs scores', async () => {
    const { host, player } = setup()
    const [ann, bob, cid] = [player(1), player(2), player(3)]
    await flush()
    ann.join('Ann')
    bob.join('Bob')
    cid.join('Cid')
    await flush()
    expect(host.state.value.players.map((p) => p.name)).toEqual(['Ann', 'Bob', 'Cid'])

    host.dispatch({ type: 'loadBoard', board, dailyDoubles: [] })
    host.dispatch({ type: 'startGame', settings: EMOJI })
    host.dispatch({ type: 'selectClue', ref: { round: 0, category: 0, clue: 0 } })
    await flush()
    expect(bob.state.value?.current?.text).toBe('The planet known as the Red Planet')
    expect(bob.canBuzz.value).toBe(false)

    host.dispatch({ type: 'openBuzzers', target: 3 })
    await flush()
    expect(host.state.value.current?.status).toBe('open')
    expect(bob.canBuzz.value).toBe(true)

    // Bob's buzz reaches the bridge first, so Bob wins even though Cid also buzzed.
    expect(bob.press(3)).toBe('buzzed')
    expect(cid.press(3)).toBe('buzzed')
    await flush()
    expect(host.state.value.current?.buzzWinner).toBe(bob.playerId)
    expect(ann.buzzWinnerName.value).toBe('Bob')
    expect(cid.buzzWinnerName.value).toBe('Bob')

    host.dispatch({ type: 'judge', correct: false })
    host.dispatch({ type: 'openBuzzers', target: 5 })
    await flush()
    expect(bob.canBuzz.value).toBe(false)
    expect(bob.press(5)).toBe('ignored')
    cid.press(5)
    await flush()
    host.dispatch({ type: 'judge', correct: true })
    await flush()
    expect(ann.state.value?.players.map((p) => p.score)).toEqual([0, -200, 200])
    expect(ann.state.value?.current?.answer).toBe('Mars')
    expect(ann.state.value?.control).toBe(cid.playerId)

    host.undo()
    await flush()
    expect(ann.state.value?.current?.status).toBe('answering')
    expect(ann.state.value?.players.map((p) => p.score)).toEqual([0, -200, 0])
  })

  it.each([false, true])('shows the emoji on phones only while buzzers are open (option on: %s)', async (emojiOnPhones) => {
    const { host, player } = setup()
    const [ann, bob] = [player(1), player(2)]
    await flush()
    ann.join('Ann')
    bob.join('Bob')
    await flush()
    host.dispatch({ type: 'loadBoard', board, dailyDoubles: [] })
    host.dispatch({ type: 'startGame', settings: { buzzStyle: 'emoji', emojiOnPhones, roundIntro: false } })
    host.dispatch({ type: 'selectClue', ref: { round: 0, category: 0, clue: 0 } })
    await flush()
    expect(ann.phoneTarget.value).toBeNull()

    host.dispatch({ type: 'openBuzzers', target: 7 })
    await flush()
    expect(ann.phoneTarget.value).toBe(emojiOnPhones ? 7 : null)

    expect(bob.press(7)).toBe('buzzed')
    await flush()
    expect(ann.phoneTarget.value).toBeNull()
  })

  it.each([undefined, true])('resumes games saved before settings existed as emoji games (emoji on phones: %s)', (emojiOnPhones) => {
    const { host, hostStorage } = setup()
    host.dispatch({ type: 'loadBoard', board, dailyDoubles: [] })
    host.dispatch({ type: 'startGame', settings: { roundIntro: false } })
    host.dispatch({ type: 'selectClue', ref: { round: 0, category: 0, clue: 0 } })
    const saved = JSON.parse(hostStorage.getItem(hostStorageKey('ROOM'))!)
    delete saved.settings
    delete saved.current.lockedUntil
    delete saved.falseStarts
    if (emojiOnPhones !== undefined) saved.emojiOnPhones = emojiOnPhones
    hostStorage.setItem(hostStorageKey('ROOM'), JSON.stringify(saved))
    const restored = new HostController({ bridge: host['bridge'], roomCode: 'ROOM', storage: hostStorage })
    expect(restored.state.value.settings).toEqual({
      ...DEFAULT_SETTINGS,
      buzzStyle: 'emoji',
      emojiOnPhones: !!emojiOnPhones,
      lockoutMs: 250, // the old 200 ms block, as close as the choices go
    })
    expect(restored.state.value.current?.lockedUntil).toEqual({})
    expect(restored.state.value.falseStarts).toEqual([])
  })

  it('stuns a player for a wrong emoji or an early tap, without sending a buzz', async () => {
    const { host, player } = setup()
    const [ann, bob] = [player(1), player(2)]
    await flush()
    ann.join('Ann')
    bob.join('Bob')
    await flush()
    host.dispatch({ type: 'loadBoard', board, dailyDoubles: [] })
    host.dispatch({ type: 'startGame', settings: EMOJI })
    host.dispatch({ type: 'selectClue', ref: { round: 0, category: 0, clue: 0 } })
    await flush()

    // Too early: buzzers aren't open yet.
    expect(ann.press(0)).toBe('stunned')
    expect(ann.stunned.value).toBe(true)
    expect(ann.press(0)).toBe('ignored')
    await new Promise((r) => setTimeout(r, EMOJI_LOCKOUT + 30))
    expect(ann.stunned.value).toBe(false)

    host.dispatch({ type: 'openBuzzers', target: 6 })
    await flush()
    expect(ann.press(1)).toBe('stunned')
    expect(ann.canBuzz.value).toBe(false)
    // Still stunned: even the right emoji does nothing, so Bob gets in first.
    expect(ann.press(6)).toBe('ignored')
    expect(bob.press(6)).toBe('buzzed')
    await flush()
    expect(host.state.value.current?.buzzWinner).toBe(bob.playerId)
  })

  it('charges a big-button false start on the host and blocks the phone', async () => {
    const { host, player } = setup()
    const [ann, bob] = [player(1), player(2)]
    await flush()
    ann.join('Ann')
    bob.join('Bob')
    await flush()
    host.dispatch({ type: 'loadBoard', board, dailyDoubles: [] })
    host.dispatch({ type: 'startGame', settings: { lockoutMs: 250, roundIntro: false } })
    host.dispatch({ type: 'selectClue', ref: { round: 0, category: 0, clue: 0 } })
    await flush()

    expect(ann.press()).toBe('stunned')
    expect(ann.lockMs.value).toBeGreaterThan(0)
    expect(ann.press()).toBe('ignored')
    await flush()
    expect(host.state.value.players.map((p) => p.score)).toEqual([-100, 0])
    expect(bob.state.value?.current?.falseStarts).toEqual([{ playerId: ann.playerId, points: 100 }])

    host.dispatch({ type: 'openBuzzers', target: 0 })
    await flush()
    expect(ann.canBuzz.value).toBe(false)
    expect(bob.canBuzz.value).toBe(true)
    expect(bob.press()).toBe('buzzed')
    await flush()
    expect(host.state.value.current?.buzzWinner).toBe(bob.playerId)

    // Once the lockout is over, Ann gets her chance after Bob's miss.
    await new Promise((r) => setTimeout(r, 300))
    host.dispatch({ type: 'judge', correct: false })
    host.dispatch({ type: 'openBuzzers', target: 0 })
    await flush()
    expect(ann.lockMs.value).toBe(0)
    expect(ann.press()).toBe('buzzed')
    await flush()
    expect(host.state.value.current?.buzzWinner).toBe(ann.playerId)
  })

  it('keeps false-start penalties through the host\'s undo', async () => {
    const { host, player } = setup()
    const [ann, bob] = [player(1), player(2)]
    await flush()
    ann.join('Ann')
    bob.join('Bob')
    await flush()
    host.dispatch({ type: 'loadBoard', board, dailyDoubles: [] })
    host.dispatch({ type: 'startGame', settings: { roundIntro: false } })
    host.dispatch({ type: 'selectClue', ref: { round: 0, category: 0, clue: 0 } })
    host.dispatch({ type: 'adjustScore', id: bob.playerId, delta: 500 })
    await flush()
    expect(ann.press()).toBe('stunned')
    await flush()
    expect(host.state.value.players.map((p) => p.score)).toEqual([-100, 500])

    // Undo the score fix: Bob's +500 goes, Ann's penalty stays, and so does her lockout.
    host.undo()
    await flush()
    expect(host.state.value.players.map((p) => p.score)).toEqual([-100, 0])
    expect(bob.state.value?.current?.falseStarts).toEqual([{ playerId: ann.playerId, points: 100 }])
    expect(host.state.value.current?.lockedUntil[ann.playerId]).toBeGreaterThan(0)

    // Undo back to the board: the penalty still stays, it's just no longer on a clue on screen.
    host.undo()
    await flush()
    expect(host.state.value.phase).toBe('board')
    expect(host.state.value.players.map((p) => p.score)).toEqual([-100, 0])
    expect(host.state.value.falseStarts).toHaveLength(1)
  })

  it('opens buzzers with the clue in quick draw and hides it from phones while someone answers', async () => {
    const { host, player } = setup()
    const [ann, bob] = [player(1), player(2)]
    await flush()
    ann.join('Ann')
    bob.join('Bob')
    await flush()
    host.dispatch({ type: 'loadBoard', board, dailyDoubles: [] })
    host.dispatch({ type: 'startGame', settings: { openMode: 'instant', roundIntro: false } })
    host.dispatch({ type: 'selectClue', ref: { round: 0, category: 0, clue: 0 }, target: 2 })
    await flush()
    expect(ann.canBuzz.value).toBe(true)
    expect(ann.state.value?.current?.text).toBe('The planet known as the Red Planet')
    expect(ann.press()).toBe('buzzed')
    await flush()
    expect(bob.state.value?.current).toMatchObject({ status: 'answering', text: null })

    host.dispatch({ type: 'judge', correct: false, target: 3 })
    await flush()
    expect(bob.canBuzz.value).toBe(true)
    expect(bob.state.value?.current?.text).toBe('The planet known as the Red Planet')
  })

  it('plays a practice buzz in the intro without scoring', async () => {
    const { host, player } = setup()
    const [ann, bob] = [player(1), player(2)]
    await flush()
    ann.join('Ann')
    bob.join('Bob')
    await flush()
    host.dispatch({ type: 'loadBoard', board, dailyDoubles: [] })
    host.dispatch({ type: 'startGame', intro: true, settings: EMOJI })
    await flush()
    expect(ann.state.value?.phase).toBe('intro')
    expect(ann.press(3)).toBe('stunned')
    await new Promise((r) => setTimeout(r, EMOJI_LOCKOUT + 20))

    host.dispatch({ type: 'openPractice', target: 3 })
    await flush()
    expect(bob.canBuzz.value).toBe(true)
    expect(bob.press(3)).toBe('buzzed')
    await flush()
    expect(ann.press(3)).toBe('buzzed')
    await flush()
    expect(ann.state.value?.practice?.hits.map((h) => h.playerId)).toEqual([bob.playerId, ann.playerId])
    expect(ann.practiceHit.value?.playerId).toBe(ann.playerId)

    host.dispatch({ type: 'endIntro' })
    await flush()
    expect(bob.state.value?.phase).toBe('board')
    expect(host.state.value.players.every((p) => p.score === 0)).toBe(true)
  })

  it('never reuses an attempt number after undo, so players can buzz again', async () => {
    const { host, player } = setup()
    const [ann, bob] = [player(1), player(2)]
    await flush()
    ann.join('Ann')
    bob.join('Bob')
    await flush()
    host.dispatch({ type: 'loadBoard', board, dailyDoubles: [] })
    host.dispatch({ type: 'startGame', intro: true, settings: EMOJI })

    host.dispatch({ type: 'openPractice', target: 3 })
    await flush()
    expect(ann.press(3)).toBe('buzzed')
    await flush()
    host.undo()
    await flush()
    host.dispatch({ type: 'openPractice', target: 5 })
    await flush()
    expect(host.state.value.practice?.attempt).toBe(2)
    expect(ann.canBuzz.value).toBe(true)
    expect(ann.press(5)).toBe('buzzed')
    await flush()
    expect(host.state.value.practice?.hits.map((h) => h.playerId)).toEqual([ann.playerId])

    // Same for a clue: undo back to the board and pick it again.
    host.dispatch({ type: 'endIntro' })
    host.dispatch({ type: 'selectClue', ref: { round: 0, category: 0, clue: 0 } })
    host.dispatch({ type: 'openBuzzers', target: 2 })
    await flush()
    expect(bob.press(2)).toBe('buzzed')
    await flush()
    host.undo()
    host.undo()
    await flush()
    expect(host.state.value.phase).toBe('board')
    host.dispatch({ type: 'selectClue', ref: { round: 0, category: 0, clue: 0 } })
    await flush()
    host.dispatch({ type: 'openBuzzers', target: 4 })
    await flush()
    expect(bob.canBuzz.value).toBe(true)
    expect(bob.press(4)).toBe('buzzed')
    await flush()
    expect(host.state.value.current?.buzzWinner).toBe(bob.playerId)
  })

  it('does not let a wrong emoji win even if a client sends it', async () => {
    const { host, player } = setup()
    const ann = player(1)
    await flush()
    ann.join('Ann')
    await flush()
    host.dispatch({ type: 'loadBoard', board, dailyDoubles: [] })
    host.dispatch({ type: 'startGame', settings: EMOJI })
    host.dispatch({ type: 'selectClue', ref: { round: 0, category: 0, clue: 0 } })
    host.dispatch({ type: 'openBuzzers', target: 2 })
    await flush()
    const cur = ann.state.value!.current!
    ann['send']({ type: 'buzz', from: 'player', playerId: ann.playerId, clueId: cur.id, attempt: cur.attempt, emoji: 4 })
    await flush()
    expect(host.state.value.current?.status).toBe('open')
  })

  it('handles Daily Double and final wagers sent by players', async () => {
    const { host, player } = setup()
    const ann = player(1)
    await flush()
    ann.join('Ann')
    await flush()
    host.dispatch({ type: 'loadBoard', board, dailyDoubles: ['0-0-0'] })
    host.dispatch({ type: 'startGame', settings: EMOJI })
    host.dispatch({ type: 'selectClue', ref: { round: 0, category: 0, clue: 0 } })
    await flush()
    expect(ann.state.value?.current?.ddPlayer).toBe(ann.playerId)
    expect(ann.state.value?.current?.ddMaxWager).toBe(1000)
    ann.wager('daily', 700)
    await flush()
    host.dispatch({ type: 'showDdClue', now: 0 })
    host.dispatch({ type: 'judge', correct: true })
    host.dispatch({ type: 'returnToBoard' })
    host.dispatch({ type: 'startFinal' })
    host.dispatch({ type: 'openFinalWagers' })
    await flush()
    ann.wager('final', 300)
    await flush()
    host.dispatch({ type: 'showFinalClue', now: Date.now(), durationMs: 30_000 })
    await flush()
    expect(ann.state.value?.final?.clue).toContain('dynamite')
    ann.finalAnswer('Alfred Nobel')
    await flush()
    host.dispatch({ type: 'closeFinalAnswers' })
    host.dispatch({ type: 'showFinalResponse' })
    await flush()
    expect(ann.state.value?.final?.judging).toMatchObject({ response: 'Alfred Nobel', wager: 300 })
    host.dispatch({ type: 'judgeFinal', correct: true })
    await flush()
    expect(ann.me.value?.score).toBe(1000)

    host.dispatch({ type: 'endGame' })
    await flush()
    const gameOver = ann.state.value?.gameOver
    expect(gameOver?.ranking).toEqual([{ playerId: ann.playerId, rank: 1, score: 1000 }])
    expect(gameOver?.awards.map((a) => a.key)).toEqual(['most-correct', 'daily-double', 'final-hero'])
    expect(host.state.value.history).toHaveLength(1)
  })

  it('late joiners and reconnecting clients resync after a bridge restart', async () => {
    const { hub, host, player, tv, hostStorage } = setup()
    const ann = player(1)
    await flush()
    ann.join('Ann')
    await flush()

    hub.stop()
    expect(ann.connection.value).toBe('connecting')
    host.dispatch({ type: 'adjustScore', id: ann.playerId, delta: 400 })
    await flush()
    expect(ann.state.value?.players).toMatchObject([{ name: 'Ann', score: 0 }])

    hub.start()
    const screen = tv()
    await flush()
    expect(ann.connection.value).toBe('open')
    expect(screen.state.value?.players).toMatchObject([{ name: 'Ann', score: 400 }])
    expect(ann.state.value?.players).toMatchObject([{ name: 'Ann', score: 400 }])

    // A host reload resumes from storage.
    const restored = new HostController({ bridge: host['bridge'], roomCode: 'ROOM', storage: hostStorage })
    expect(restored.state.value.players[0]?.score).toBe(400)
  })

  it.each(['open', 'opening'] as const)('lets everyone buzz again when the bridge restarts while buzzers are %s', async (status) => {
    const { hub, clients, host, player } = setup()
    const [ann, bob] = [player(1), player(2)]
    ann.join('Ann')
    bob.join('Bob')
    await flush()
    host.dispatch({ type: 'loadBoard', board, dailyDoubles: [] })
    host.dispatch({ type: 'startGame', settings: { roundIntro: false } })
    host.dispatch({ type: 'selectClue', ref: { round: 0, category: 0, clue: 0 } })
    await flush()
    if (status === 'opening') hub.stop()
    host.dispatch({ type: 'openBuzzers', target: 0 })
    if (status === 'open') {
      await flush()
      // The host doesn't hear it any more, so Ann's buzz is sent but never reaches it.
      hub.sleep(clients[0]!)
      expect(ann.press()).toBe('buzzed')
      hub.stop()
    }
    expect(host.state.value.current?.status).toBe(status)

    hub.start()
    await flush()
    expect(host.state.value.current?.status).toBe('open')
    expect([ann.canBuzz.value, bob.canBuzz.value]).toEqual([true, true])
    ann.press()
    await flush()
    expect(host.state.value.current?.buzzWinner).toBe(ann.playerId)
    expect(host.state.value.falseStarts).toEqual([])
  })

  it('keeps the same opening when the host only slept, so that no buzz on its way is lost', async () => {
    const { hub, clients, host, player } = setup()
    const ann = player(1)
    ann.join('Ann')
    await flush()
    host.dispatch({ type: 'loadBoard', board, dailyDoubles: [] })
    host.dispatch({ type: 'startGame', settings: { roundIntro: false } })
    host.dispatch({ type: 'selectClue', ref: { round: 0, category: 0, clue: 0 } })
    host.dispatch({ type: 'openBuzzers', target: 0 })
    await flush()
    const { attempt } = host.state.value.current!

    hub.sleep(clients[0]!)
    await flush()
    hub.wake(clients[0]!)
    await flush()
    expect(host.state.value.current).toMatchObject({ status: 'open', attempt })
  })

  it("doesn't say that the host is away while a phone wakes up", async () => {
    const { hub, clients, player } = setup()
    const ann = player(1)
    await flush()
    expect(ann.hostOnline.value).toBe(true)
    hub.sleep(clients.at(-1)!)
    expect(ann.hostOnline.value).toBe(true)
  })

  it('lets a player buzz again after pressing while only their phone was offline', async () => {
    const { clients, host, player } = setup()
    const ann = player(1)
    const phone = clients.at(-1)!
    ann.join('Ann')
    await flush()
    host.dispatch({ type: 'loadBoard', board, dailyDoubles: [] })
    host.dispatch({ type: 'startGame', settings: { roundIntro: false } })
    host.dispatch({ type: 'selectClue', ref: { round: 0, category: 0, clue: 0 } })
    host.dispatch({ type: 'openBuzzers', target: 0 })
    await flush()

    vi.mocked(phone.publish).mockReturnValueOnce(false)
    expect(ann.press()).toBe('ignored')
    expect(ann.hasBuzzed.value).toBe(false)

    expect(host.state.value.current?.status).toBe('open')
    expect(ann.canBuzz.value).toBe(true)
    expect(ann.press()).toBe('buzzed')
    await flush()
    expect(host.state.value.current?.buzzWinner).toBe(ann.playerId)
  })

  it('shows the game to a board that comes while the host is away, without any answers', async () => {
    const { host, player, tv } = setup()
    const ann = player(1)
    ann.join('Ann')
    await flush()
    host.dispatch({ type: 'loadBoard', board, dailyDoubles: [] })
    host.dispatch({ type: 'startGame', settings: { roundIntro: false } })
    host.dispatch({ type: 'selectClue', ref: { round: 0, category: 0, clue: 0 } })
    await flush()
    expect(ann.hostOnline.value).toBe(true)
    host.stop()
    await flush()
    expect(ann.hostOnline.value).toBe(false)

    const screen = tv()
    await flush()
    expect(screen.hostOnline.value).toBe(false)
    expect(screen.state.value?.current?.text).toBe('The planet known as the Red Planet')
    expect(JSON.stringify(screen.state.value)).not.toContain('Mars')
  })

  it('lets a player join while the host is away', async () => {
    const { host, player } = setup()
    host.stop()
    const ann = player(1)
    ann.join('Ann')
    await flush()
    expect(ann.me.value).toBeNull()

    host.start()
    await flush()
    expect(host.state.value.players.map((p) => p.name)).toEqual(['Ann'])
    expect(ann.me.value?.name).toBe('Ann')
  })

  it("a reloaded host replaces the room's state with its own", async () => {
    const { host, player, connect, hostStorage } = setup()
    const ann = player(1)
    ann.join('Ann')
    await flush()
    host.stop()
    // Saved, but the page was gone before it could be shared.
    host.dispatch({ type: 'adjustScore', id: ann.playerId, delta: 400 })
    await flush()
    expect(ann.me.value?.score).toBe(0)

    const reloaded = new HostController({ bridge: connect(), roomCode: 'ROOM', storage: hostStorage })
    reloaded.start()
    stops.push(() => reloaded.stop())
    await flush()
    expect(ann.me.value?.score).toBe(400)
  })

  it("puts its own state back when someone else has replaced the room's, like a second host tab", async () => {
    vi.useFakeTimers()
    stops.push(() => vi.useRealTimers())
    const { host, player, connect, hostStorage } = setup()
    const ann = player(1)
    ann.join('Ann')
    await vi.advanceTimersByTimeAsync(0)
    host.dispatch({ type: 'loadBoard', board, dailyDoubles: [] })
    host.dispatch({ type: 'startGame', settings: { roundIntro: false } })
    host.dispatch({ type: 'selectClue', ref: { round: 0, category: 0, clue: 0 } })
    host.dispatch({ type: 'openBuzzers', target: 0 })
    await vi.advanceTimersByTimeAsync(0)
    expect(ann.canBuzz.value).toBe(true)

    // It resumes the saved game, with the buzzers closed.
    const second = new HostController({ bridge: connect(), roomCode: 'ROOM', storage: hostStorage })
    second.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(ann.canBuzz.value).toBe(false)
    second.stop()

    await vi.advanceTimersByTimeAsync(3000)
    expect(ann.canBuzz.value).toBe(true)
  })

  it("continues a blur reveal after a reload by the bridge's clock, not the device's", async () => {
    const reveal = { elapsedMs: 0, runningSince: Date.now() - 2000, seconds: 10, shrinkPoints: true, baseValue: 400 }
    const { host, connect, hostStorage } = setup()
    await flush()
    host.dispatch({ type: 'loadBoard', board, dailyDoubles: [] })
    host.dispatch({ type: 'startGame', settings: { roundIntro: false } })
    host.dispatch({ type: 'selectClue', ref: { round: 0, category: 0, clue: 0 } })
    host.stop()
    const saved = structuredClone(host.state.value)
    Object.assign(saved.current!, { status: 'open', reveal })
    hostStorage.setItem(hostStorageKey('ROOM'), JSON.stringify(saved))

    // This device is 30 s ahead, which it only knows once the bridge has answered.
    const bridge = connect()
    const now = vi.spyOn(bridge, 'now').mockImplementation(() => Date.now() + 30_000)
    const reloaded = new HostController({ bridge, roomCode: 'ROOM', storage: hostStorage })
    reloaded.start()
    stops.push(() => reloaded.stop())
    expect(reloaded.state.value.current?.status).toBe('closed')
    now.mockRestore()
    await flush()
    const after = reloaded.state.value.current!.reveal!
    expect(after.runningSince).toBeNull()
    expect(after.elapsedMs).toBeGreaterThanOrEqual(2000)
    expect(after.elapsedMs).toBeLessThan(4000)
  })

  it('says that the host is away when its state is from another version of the app', async () => {
    const { hub, player } = setup()
    const ann = player(1)
    await flush()
    expect(ann.hostOnline.value).toBe(true)
    const newer = hub.createClient().join(roomTopic('ROOM'), { id: 'host' })
    await flush()
    newer.setState({ v: PROTOCOL_VERSION + 1, phase: 'lobby' })
    await flush()
    expect(ann.hostOnline.value).toBe(false)
  })

  it('shows who is connected, to the host and everyone else', async () => {
    const { host, player } = setup()
    const [ann, bob] = [player(1), player(2)]
    ann.join('Ann')
    bob.join('Bob')
    await flush()
    const connected = (online: ReadonlySet<string>) => [ann, bob].map((p) => online.has(p.playerId))
    expect(connected(host.online.value)).toEqual([true, true])

    bob.stop()
    await flush()
    expect(connected(host.online.value)).toEqual([true, false])
    expect(connected(ann.online.value)).toEqual([true, false])
    // Still in the game, for when they are back.
    expect(host.state.value.players).toHaveLength(2)
  })

  it('shares the state again when the bridge had no space for it', async () => {
    vi.useFakeTimers()
    stops.push(() => vi.useRealTimers())
    const { hub, host, player } = setup()
    const ann = player(1)
    ann.join('Ann')
    await vi.advanceTimersByTimeAsync(0)
    hub.isFull = true
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    stops.push(() => warn.mockRestore())
    host.dispatch({ type: 'adjustScore', id: ann.playerId, delta: 400 })
    await vi.advanceTimersByTimeAsync(0)
    expect(ann.me.value?.score).toBe(0)

    hub.isFull = false
    await vi.advanceTimersByTimeAsync(3000)
    expect(ann.me.value?.score).toBe(400)
  })

  it('publishes everything as volatile, so that nothing arrives late after a reconnect', async () => {
    vi.useFakeTimers()
    stops.push(() => vi.useRealTimers())
    const settle = () => vi.advanceTimersByTimeAsync(0)
    const { clients, host, player } = setup()
    const ann = player(1)
    ann.join('Ann')
    await settle()
    host.dispatch({ type: 'loadBoard', board, dailyDoubles: [] })
    host.dispatch({ type: 'startGame', settings: { roundIntro: false } })
    host.dispatch({ type: 'selectClue', ref: { round: 0, category: 0, clue: 0 } })
    host.dispatch({ type: 'openBuzzers', target: 0 })
    await settle()
    ann.press()
    ann.react(0)
    ann.wager('final', 100)
    ann.finalAnswer('Mars')
    host.dispatch({ type: 'endRound' })
    host.dispatch({ type: 'selectClue', ref: { round: 1, category: 0, clue: 0 } })
    host.dispatch({ type: 'openAnswers', now: Date.now() })
    await settle()
    ann.clueAnswer('Titanic')
    await settle()

    // Every type of message there is, so that a new one has to be added here.
    const published = clients.flatMap((client) => vi.mocked(client.publish).mock.calls)
    const types = new Set(published.map(([, data]) => (data as Message).type))
    expect([...types].sort()).toEqual(MessageSchema.options.map((o) => o.shape.type.value).sort())
    expect(published.filter(([, , options]) => !options?.volatile)).toEqual([])
  })

  it('shows player reactions on the board screen, one per second per player, only when allowed', async () => {
    const { host, player, tv, connect } = setup()
    const ann = player(1)
    const screen = tv()
    await flush()
    ann.join('Ann')
    await flush()
    host.dispatch({ type: 'loadBoard', board, dailyDoubles: [] })
    host.dispatch({ type: 'startGame', settings: { roundIntro: false } })
    await flush()

    expect(ann.react(2)).toBe(true)
    // The phone holds back a second reaction within the second…
    expect(ann.react(3)).toBe(false)
    await flush()
    expect(screen.reactions.value.map((r) => [r.playerId, r.emoji])).toEqual([[ann.playerId, 2]])
    // …and the TV ignores one that gets through anyway, and any from someone not in the game.
    const bridge = connect()
    await flush()
    bridge.publish(roomTopic('ROOM'), encode({ type: 'react', from: 'player', playerId: ann.playerId, emoji: 4 }), { echo: false })
    bridge.publish(roomTopic('ROOM'), encode({ type: 'react', from: 'player', playerId: 'stranger', emoji: 4 }), { echo: false })
    await flush()
    expect(screen.reactions.value).toHaveLength(1)

    host.dispatch({ type: 'resetToLobby' })
    host.dispatch({ type: 'startGame', settings: { roundIntro: false, reactions: false } })
    await flush()
    expect(ann.react(1)).toBe(false)
  })

  it('collects all-play answers and closest guesses from phones', async () => {
    const { host, player } = setup()
    const [ann, bob] = [player(1), player(2)]
    await flush()
    ann.join('Ann')
    bob.join('Bob')
    await flush()
    host.dispatch({ type: 'loadBoard', board, dailyDoubles: [] })
    host.dispatch({ type: 'startGame', settings: { roundIntro: false } })
    host.dispatch({ type: 'endRound' })
    host.dispatch({ type: 'selectClue', ref: { round: 1, category: 0, clue: 0 } })
    await flush()
    // Too early: answers aren't open yet.
    expect(ann.clueAnswer('Titanic')).toBe(false)
    host.dispatch({ type: 'openAnswers', now: Date.now() })
    await flush()
    ann.clueAnswer('Titanic')
    bob.clueAnswer('Lusitania')
    await flush()
    expect(bob.state.value?.current?.answered).toEqual([ann.playerId, bob.playerId])
    host.dispatch({ type: 'closeAnswers' })
    host.dispatch({ type: 'finishJudging' })
    await flush()
    expect(bob.state.value?.players.map((p) => p.score)).toEqual([400, 0])

    host.dispatch({ type: 'returnToBoard' })
    host.dispatch({ type: 'selectClue', ref: { round: 1, category: 1, clue: 1 } })
    host.dispatch({ type: 'openAnswers', now: Date.now() })
    await flush()
    ann.clueAnswer(70)
    bob.clueAnswer(90)
    await flush()
    host.dispatch({ type: 'closeAnswers' })
    await flush()
    expect(ann.state.value?.current?.results?.find((r) => r.correct)?.playerId).toBe(bob.playerId)
  })

  it('sends a kicked player back to the join form', async () => {
    const { host, player } = setup()
    const ann = player(1)
    await flush()
    ann.join('Ann')
    await flush()
    await flush()
    host.dispatch({ type: 'removePlayer', id: ann.playerId })
    await flush()
    expect(ann.joinedName.value).toBeNull()
  })
})
