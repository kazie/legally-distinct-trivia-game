<script setup lang="ts">
import type { ConnectionStatus } from '@kazie/event-bridge-client'
import { computed, onMounted, onUnmounted, ref, shallowRef } from 'vue'
import BoardGrid from '@/components/BoardGrid.vue'
import ClueExtras from '@/components/ClueExtras.vue'
import ConnectionBadge from '@/components/ConnectionBadge.vue'
import Icon from '@/components/Icon.vue'
import InstantBoard from '@/components/InstantBoard.vue'
import JoinQr from '@/components/JoinQr.vue'
import MediaCheck from '@/components/MediaCheck.vue'
import { BUZZ_EMOJIS, formatCountdown, formatSeconds, photoFinishText, pickBuzzTarget } from '@/game/buzzPad'
import { allBoards, downloadCsv, downloadJson, saveNewDraft, type BoardEntry } from '@/content/boards'
import { lintBoard } from '@/content/lint'
import { validateBoard, type Board } from '@/content/schema'
import { clueOf, ddMaxWager, pickDailyDoubles, TIEBREAK_ID, type Action } from '@/game/engine'
import { allAnswers, matchAnswer, type AnswerMatch } from '@/game/fuzzy'
import { HostController } from '@/game/hostController'
import { liveClueValue } from '@/game/reveal'
import { toPublicState } from '@/game/publicView'
import { gameResults, resultRows } from '@/game/stats'
import { ANSWER_TIMER_CHOICES, formatLockout, LOCKOUT_CHOICES, normalizeSettings, PENALTY_CHOICES, wrongAnswerPoints, type GameSettings } from '@/game/settings'
import { useWakeLock } from '@/composables/useWakeLock'
import { ignoreHotkey } from '@/keys'
import { useBridge } from '@/net/useBridge'
import { EMOJI_ON_PHONES_KEY, LAST_HOST_ROOM_KEY, SETTINGS_KEY, SHOW_INTRO_KEY, useStorages } from '@/storage'

const props = defineProps<{ room: string }>()

const bridge = useBridge()
const { local } = useStorages()
const host = new HostController({ bridge, roomCode: props.room, storage: local })
const game = host.state
const connection = ref<ConnectionStatus>('closed')
const clock = ref(Date.now())
const pub = computed(() => toPublicState(game.value, clock.value))

const boards = shallowRef<BoardEntry[]>(allBoards())
/** While an instant board is being made: the picker is locked so it doesn't replace a board picked meanwhile. */
const makingBoard = ref(false)
const selectedBoardKey = ref(game.value.board ? `${boardSource(game.value.board.id)}:${game.value.board.id}` : '')
const finalSeconds = ref(30)
const pauseMinutes = ref(0)
const pauseMessage = ref('')
const wagerInput = ref<number | null>(null)
const adjust = ref<Record<string, number | null>>({})
const showIntro = ref(local?.getItem(SHOW_INTRO_KEY) !== 'false')
const settings = ref<GameSettings>(loadSettings())
// The host tab runs the game: if it sleeps, every screen stalls.
useWakeLock()

/** The host's last choices, or the defaults (keeping the old emoji-on-phones checkbox if that's all there is). */
function loadSettings(): GameSettings {
  try {
    const saved = local?.getItem(SETTINGS_KEY)
    if (saved) return normalizeSettings(JSON.parse(saved))
  } catch {
    // Broken value: start from the defaults.
  }
  return normalizeSettings({ emojiOnPhones: local?.getItem(EMOJI_ON_PHONES_KEY) === 'true' })
}

/** Whether a false start costs anything: only the big button with the host opening buzzers has false starts. */
const falseStartsApply = computed(() => settings.value.buzzStyle === 'button' && settings.value.openMode === 'host')
/** A buzz target for the next opening; the host picks it even for the big button, it just isn't shown then. */
const nextTarget = () => pickBuzzTarget(cur.value?.target ?? null)

const joinUrl = `${location.origin}/play/${props.room}`
const boardUrl = `${location.origin}/board/${props.room}`

const cur = computed(() => game.value.current)
const final = computed(() => game.value.final)
const board = computed(() => game.value.board)
/** Who answered the clue on screen right: the buzz winner, or everyone right on an all-play or closest clue. */
const rightNames = computed(() => cur.value?.attempts.filter((a) => a.correct).map((a) => nameOf(a.playerId)).join(', ') ?? '')
const shown = computed(() => (cur.value ? clueOf(game.value, cur.value) : null))
const clue = computed(() => shown.value?.clue)
const categoryName = computed(() => shown.value?.category)
/** Hints for judging typed answers, by player: matches an accepted answer, or close to one. */
function matchesFor(texts: Record<string, string | undefined>, item: { answer: string; acceptedAnswers?: string[] } | undefined) {
  const answers = item ? allAnswers(item) : []
  return Object.fromEntries(Object.entries(texts).map(([id, text]) => [id, matchAnswer(text ?? '', answers)])) as Record<string, AnswerMatch>
}
const finalMatches = computed(() => matchesFor(final.value?.answers ?? {}, board.value?.final))
const clueMatches = computed(() =>
  cur.value?.kind === 'allPlay' ? matchesFor(Object.fromEntries(Object.entries(cur.value.answers).map(([id, a]) => [id, a.text])), clue.value) : {},
)
const wrongCost = computed(() => (cur.value ? wrongAnswerPoints(game.value.settings, cur.value.value, cur.value.dailyDouble) : 0))
const nameOf = (id: string | null | undefined) => game.value.players.find((p) => p.id === id)?.name ?? '—'
const connectedIds = computed(() => new Set(pub.value.players.filter((p) => p.connected).map((p) => p.id)))
const judgingId = computed(() => final.value?.order[final.value.index] ?? null)
const practice = computed(() => game.value.practice)
/** Heads-ups for the board the game actually holds (only shown in the lobby, so only linted there). */
const headsUps = computed(() => (game.value.phase === 'lobby' && board.value ? lintBoard(board.value).length : 0))

function boardSource(id: string) {
  return allBoards().find((b) => b.id === id)?.source ?? 'repo'
}

function act(action: Action) {
  host.dispatch(action)
}

function loadSelectedBoard() {
  const entry = boards.value.find((b) => `${b.source}:${b.id}` === selectedBoardKey.value)
  if (entry?.board) act({ type: 'loadBoard', board: entry.board, dailyDoubles: pickDailyDoubles(entry.board) })
}

/** A fresh Open Trivia DB board: kept as a new editor draft (to tweak or replay) and loaded right away. */
function loadInstantBoard(board: Board) {
  const validation = validateBoard(board)
  if (!validation.ok) throw new Error(validation.issues.map((i) => i.message).join('; '))
  const id = saveNewDraft(validation.board, validation.board.id)
  boards.value = allBoards()
  selectedBoardKey.value = `draft:${id}`
  loadSelectedBoard()
}

function startGame() {
  local?.setItem(SHOW_INTRO_KEY, String(showIntro.value))
  local?.setItem(SETTINGS_KEY, JSON.stringify(settings.value))
  act({ type: 'startGame', intro: showIntro.value, settings: settings.value })
}

function openPractice() {
  act({ type: 'openPractice', target: pickBuzzTarget(practice.value?.target ?? null) })
}

function selectClue(category: number, clueIndex: number) {
  act({ type: 'selectClue', ref: { round: game.value.round, category, clue: clueIndex }, target: pickBuzzTarget(null) })
  wagerInput.value = null
}

function setHostWager(kind: 'daily' | 'final', id: string | null, amount: number | null) {
  if (!id || amount === null || !Number.isFinite(amount)) return
  act(kind === 'daily' ? { type: 'setDdWager', id, amount } : { type: 'setFinalWager', id, amount })
}

function applyAdjust(id: string, sign: 1 | -1) {
  const amount = adjust.value[id]
  if (!amount) return
  act({ type: 'adjustScore', id, delta: sign * amount })
  adjust.value = { ...adjust.value, [id]: null }
}

function rename(id: string) {
  const name = prompt('New name', nameOf(id))
  if (name) act({ type: 'renamePlayer', id, name })
}

function kick(id: string) {
  if (confirm(`Remove ${nameOf(id)} from the game?`)) act({ type: 'removePlayer', id })
}

function confirmThen(message: string, action: Action) {
  if (confirm(message)) act(action)
}

/** `office-party-2026-10-30` */
function resultsName(): string {
  return `${board.value?.id ?? 'game'}-${new Date().toISOString().slice(0, 10)}`
}

function downloadResults(format: 'json' | 'csv') {
  if (format === 'json') return downloadJson(`${resultsName()}.json`, gameResults(game.value))
  const rows = resultRows(game.value)
  downloadCsv(`${resultsName()}.csv`, [
    ['Rank', 'Name', 'Score', 'Correct', 'Wrong', 'False starts', 'Average buzz (s)', 'Best streak'],
    ...rows.map((r) => [r.rank, r.name, r.score, r.correct, r.wrong, r.falseStarts, r.avgBuzzSeconds, r.bestStreak]),
  ])
}

function copy(text: string) {
  navigator.clipboard?.writeText(text)
}

/** Breaks are only between clues. */
const canPause = computed(() => (game.value.phase === 'board' || game.value.phase === 'final_category') && !game.value.pause)

function togglePause() {
  if (game.value.pause) return act({ type: 'resume' })
  const until = pauseMinutes.value ? Date.now() + pauseMinutes.value * 60_000 : null
  act({ type: 'pause', message: pauseMessage.value, until })
}

function onKey(event: KeyboardEvent) {
  if (ignoreHotkey(event)) return
  const c = cur.value
  const key = event.key.toLowerCase()
  if (key === 'z') return host.undo()
  if (key === 'p' && !event.repeat && (game.value.pause || canPause.value)) return togglePause()
  if (game.value.phase === 'board' && game.value.categoriesShown !== null && !event.repeat) {
    if (key === ' ' || key === 'arrowright') act({ type: 'showNextCategory' })
    else if (key === 'enter') act({ type: 'showAllCategories' })
    else return
    return event.preventDefault()
  }
  if (game.value.phase === 'intro' && (key === ' ' || key === 'b')) {
    // Holding the key would otherwise reopen practice on every auto-repeat.
    if (!event.repeat) openPractice()
    return event.preventDefault()
  }
  if (!c) return
  if (c.kind !== 'buzz' && key === ' ' && c.status === 'reading') act({ type: 'openAnswers', now: Date.now() })
  else if (key === ' ' && c.status === 'collecting') act({ type: 'closeAnswers' })
  else if (key === 'enter' && c.status === 'judging') act({ type: 'finishJudging' })
  else if ((key === ' ' || key === 'b') && (c.status === 'reading' || c.status === 'closed')) act({ type: 'openBuzzers', target: nextTarget() })
  else if (key === 'c' && c.status === 'answering') act({ type: 'judge', correct: true })
  else if (key === 'x' && c.status === 'answering') act({ type: 'judge', correct: false, target: nextTarget() })
  else if (key === 'r' && c.status !== 'revealed') act({ type: 'revealAnswer' })
  else if (key === 'enter' && c.status === 'revealed') act({ type: 'returnToBoard' })
  else return
  event.preventDefault()
}

let ticker: ReturnType<typeof setInterval> | undefined
let offStatus: (() => void) | undefined
onMounted(() => {
  local?.setItem(LAST_HOST_ROOM_KEY, props.room)
  host.start()
  offStatus = bridge.onStatus((s) => (connection.value = s))
  connection.value = bridge.status
  ticker = setInterval(() => (clock.value = Date.now()), 1000)
  window.addEventListener('keydown', onKey)
})
onUnmounted(() => {
  host.stop()
  offStatus?.()
  clearInterval(ticker)
  window.removeEventListener('keydown', onKey)
})
</script>

<template>
  <main class="host">
    <header class="row topbar">
      <strong class="display title">Host · room <span class="gold code">{{ room }}</span></strong>
      <a :href="boardUrl" target="_blank" class="btn small">Open board screen ↗</a>
      <button class="small" @click="copy(joinUrl)" title="Copy player link">Copy join link</button>
      <span class="spacer" />
      <button class="small" :disabled="!host.canUndo.value" title="Undo (Z)" @click="host.undo()">↶ Undo</button>
      <ConnectionBadge :status="connection" />
    </header>

    <section class="main stack">
      <!-- Lobby -->
      <div v-if="game.phase === 'lobby'" class="panel stack">
        <h2>Set up</h2>
        <div class="lobby">
          <div class="stack">
            <label>
              Board
              <select v-model="selectedBoardKey" :disabled="makingBoard" @change="loadSelectedBoard">
                <option value="" disabled>Choose a board…</option>
                <option v-for="b in boards" :key="`${b.source}:${b.id}`" :value="`${b.source}:${b.id}`" :disabled="!b.board">
                  {{ b.title }} ({{ b.source === 'draft' ? 'editor draft' : 'file' }}{{ b.board ? '' : `, ${b.issues.length} problems` }})
                </option>
              </select>
            </label>
            <div class="row">
              <InstantBoard v-model:busy="makingBoard" :on-ready="loadInstantBoard" />
              <button class="small ghost" @click="boards = allBoards()">Refresh list</button>
              <RouterLink class="btn small ghost" :to="{ name: 'editor' }" target="_blank">Open editor ↗</RouterLink>
            </div>
            <div v-if="board" class="muted">
              <strong class="gold">{{ board.title }}</strong> ·
              {{ board.rounds.length }} round(s)
              <template v-for="r in board.rounds" :key="r.name">
                · {{ r.name }}: {{ r.categories.length }}×{{ r.categories[0]?.clues.length }}</template
              >
              <template v-if="board.final"> · final round</template>
              · {{ game.dailyDoubles.length }} Daily Double(s)
              <div v-if="headsUps" class="warn-note">
                <Icon name="warning" /> {{ headsUps }} heads-up(s) in this board (giveaways, duplicates or long text): see the editor.
              </div>
              <MediaCheck :board="board" auto />
            </div>
            <p class="muted">Players join at <a :href="joinUrl" target="_blank">{{ joinUrl }}</a> with code <strong>{{ room }}</strong>.</p>
            <label class="check">
              <input v-model="showIntro" type="checkbox" />
              Show introduction &amp; practice buzz first
            </label>
            <fieldset class="settings stack">
              <legend>Buzzers</legend>
              <div class="choices">
                <label class="check">
                  <input v-model="settings.buzzStyle" type="radio" value="button" />
                  Big button
                </label>
                <label class="check">
                  <input v-model="settings.buzzStyle" type="radio" value="emoji" />
                  Emoji pad: tap the emoji shown on the TV
                </label>
              </div>
              <label v-if="settings.buzzStyle === 'emoji'" class="check indent">
                <input v-model="settings.emojiOnPhones" type="checkbox" />
                Show the buzz emoji on phones too (fair for players watching a video call)
              </label>
              <div class="choices">
                <label class="check">
                  <input v-model="settings.openMode" type="radio" value="host" />
                  You open the buzzers after reading the clue
                </label>
                <label class="check">
                  <input v-model="settings.openMode" type="radio" value="instant" />
                  Quick draw: buzzers open with the clue, and the clue hides when someone buzzes
                </label>
              </div>
              <div class="row">
                <label class="inline">
                  Pressing too early costs
                  <select v-model.number="settings.falseStartPenalty" :disabled="!falseStartsApply">
                    <option v-for="p in PENALTY_CHOICES" :key="p" :value="p">
                      {{ p === 0 ? 'no points' : `${p * 100}% of the clue` }}
                    </option>
                  </select>
                </label>
                <label class="inline">
                  and blocks for
                  <select v-model.number="settings.lockoutMs">
                    <option v-for="ms in LOCKOUT_CHOICES" :key="ms" :value="ms">{{ formatLockout(ms) }}</option>
                  </select>
                </label>
              </div>
              <p class="muted hint">
                <template v-if="settings.buzzStyle === 'emoji'">A wrong emoji or a tap before the buzzers open only blocks.</template>
                <template v-else-if="!falseStartsApply">In quick draw there's no "too early", except in the practice buzz.</template>
                <template v-else>Pressing before you open the buzzers is a false start.</template>
              </p>
            </fieldset>
            <label class="check">
              <input v-model="settings.wrongAnswerPenalty" type="checkbox" />
              Wrong answers cost points (turn off for kids or casual games)
            </label>
            <label class="inline">
              Time to answer after buzzing
              <select v-model.number="settings.answerTimerMs">
                <option v-for="ms in ANSWER_TIMER_CHOICES" :key="ms" :value="ms">{{ ms ? `${ms / 1000} s` : 'no timer' }}</option>
              </select>
              <span class="muted">(a countdown on the TV; you still judge)</span>
            </label>
            <label class="check">
              <input v-model="settings.roundIntro" type="checkbox" />
              Reveal each round's categories one by one
            </label>
            <label class="check">
              <input v-model="settings.reactions" type="checkbox" />
              Players can send emoji reactions to the TV
            </label>
            <label class="check">
              <input v-model="settings.mediaOnPhones" type="checkbox" />
              Show pictures and video on phones too (audio always plays there)
            </label>
            <button class="primary" :disabled="!board" @click="startGame">
              Start game with {{ game.players.length }} player(s)
            </button>
          </div>
          <JoinQr :url="joinUrl" :size="180" />
        </div>
      </div>

      <!-- Intro -->
      <div v-else-if="game.phase === 'intro' && practice" class="panel stack">
        <h2>Introduction</h2>
        <p class="muted">
          The board screen explains the rules. Run a practice buzz or two so everyone learns to
          {{ game.settings.buzzStyle === 'emoji' ? 'tap the emoji shown on the TV' : 'press the button when it lights up' }}.
          No points are scored or lost.
        </p>
        <div class="row">
          <button class="primary big" @click="openPractice">
            {{ practice.target === null ? 'Practice buzz' : 'Practice again' }} <kbd>Space</kbd>
          </button>
          <span v-if="practice.status === 'opening'" class="waiting">Opening…</span>
          <span
            v-if="game.settings.buzzStyle === 'emoji' && practice.target !== null && practice.status !== 'reading'"
            class="target"
            title="Emoji players must tap"
          >
            {{ BUZZ_EMOJIS[practice.target] }}
          </span>
          <span v-if="practice.target !== null" class="muted">
            {{ practice.hits.length }} / {{ game.players.length }} buzzed
          </span>
          <span class="spacer" />
          <button class="primary" @click="act({ type: 'endIntro' })">Start {{ board?.rounds[0]?.name ?? 'game' }}</button>
        </div>
        <ol v-if="practice.hits.length" class="hits">
          <li v-for="hit in practice.hits" :key="hit.playerId">
            {{ nameOf(hit.playerId) }} <span class="muted">{{ formatSeconds(hit.ms) }}</span>
          </li>
        </ol>
      </div>

      <!-- Break -->
      <div v-else-if="game.pause" class="panel stack">
        <h2><Icon name="pause" class="gold" /> Break</h2>
        <p>
          The board screen shows “{{ game.pause.message || 'Short break' }}”
          <template v-if="game.pause.until">and counts down: back in {{ formatCountdown(Math.max(0, game.pause.until - clock)) }}</template>
          <template v-else>with no timer</template>.
        </p>
        <button class="primary big" @click="act({ type: 'resume' })">Resume <kbd>P</kbd></button>
      </div>

      <!-- Board -->
      <div v-else-if="game.phase === 'board' && pub.round" class="stack">
        <div class="row">
          <h2>{{ pub.round.name }}</h2>
          <span class="muted">
            {{ game.control ? `${nameOf(game.control)} picks` : 'Pick a clue' }} · gold border = Daily Double
          </span>
          <span class="spacer" />
          <button class="small ghost" @click="confirmThen('End this round now?', { type: 'endRound' })">End round</button>
          <button v-if="board?.final" class="small ghost" @click="confirmThen('Skip to the final round?', { type: 'startFinal' })">
            Go to final
          </button>
          <button class="small ghost" @click="confirmThen('End the game now?', { type: 'endGame' })">End game</button>
        </div>
        <div v-if="pub.round.categoriesShown !== null" class="row">
          <button class="primary big" @click="act({ type: 'showNextCategory' })">
            Next category ({{ pub.round.categoriesShown + 1 }}/{{ pub.round.categories.length }}) <kbd>Space</kbd>
          </button>
          <button @click="act({ type: 'showAllCategories' })">Show all <kbd>Enter</kbd></button>
          <span class="muted">
            Next up: {{ board?.rounds[game.round]?.categories[pub.round.categoriesShown]?.name }}
          </span>
        </div>
        <BoardGrid :round="pub.round" selectable :daily-doubles="game.dailyDoubles" @select="selectClue" />
      </div>

      <!-- Clue -->
      <div v-else-if="game.phase === 'clue' && cur && clue" class="panel stack clue-panel">
        <div class="row">
          <span class="pill">{{ categoryName }}</span>
          <span v-if="cur.id === TIEBREAK_ID" class="pill gold">Tie-breaker</span>
          <span v-else class="value">{{ liveClueValue(cur, clock) }}</span>
          <span v-if="cur.dailyDouble" class="pill gold">Daily Double</span>
          <span class="spacer" />
          <span class="muted">Status: {{ cur.status.replace('_', ' ') }}</span>
        </div>
        <p class="clue serif">{{ clue.clue }}</p>
        <div class="answer">
          <span class="muted">Answer</span>
          <strong class="gold serif">{{ clue.answer }}</strong>
          <span v-if="clue.notes" class="muted">Note: {{ clue.notes }}</span>
          <ClueExtras :item="clue" />
        </div>

        <!-- Daily Double wager -->
        <div v-if="cur.status === 'dd_wager'" class="stack">
          <label>
            Player
            <select :value="cur.ddPlayer ?? ''" @change="act({ type: 'setDdPlayer', id: ($event.target as HTMLSelectElement).value })">
              <option value="" disabled>Who found it?</option>
              <option v-for="p in game.players" :key="p.id" :value="p.id">{{ p.name }} ({{ p.score }})</option>
            </select>
          </label>
          <div v-if="cur.ddPlayer" class="row">
            <span>Wager: <strong class="gold">{{ cur.ddWager ?? 'waiting for player…' }}</strong></span>
            <span class="muted">(max {{ ddMaxWager(game, cur.ddPlayer) }})</span>
            <span class="spacer" />
            <input v-model.number="wagerInput" type="number" min="0" class="narrow" placeholder="Set wager" />
            <button class="small" @click="setHostWager('daily', cur.ddPlayer, wagerInput)">Set</button>
          </div>
          <button class="primary" :disabled="cur.ddWager === null" @click="act({ type: 'showDdClue', now: Date.now() })">Show clue</button>
        </div>

        <!-- All-play and closest: everyone answers on their phone -->
        <div v-else-if="cur.kind !== 'buzz' && cur.status !== 'revealed'" class="stack">
          <div v-if="cur.status === 'reading'" class="row">
            <button class="primary big" @click="act({ type: 'openAnswers', now: Date.now() })">Open answers <kbd>Space</kbd></button>
            <button @click="act({ type: 'revealAnswer' })">Skip – reveal <kbd>R</kbd></button>
            <span class="muted">
              {{ cur.kind === 'closest' ? 'Closest number: the nearest guess wins' : 'All-play: every right answer scores, wrong ones cost nothing' }}
            </span>
          </div>
          <div v-else-if="cur.status === 'collecting'" class="row">
            <span class="waiting">
              Answering · {{ Math.max(0, Math.ceil(((cur.answerEndsAt ?? 0) - clock) / 1000)) }} s ·
              {{ Object.keys(cur.answers).length }}/{{ game.players.length }} answered
            </span>
            <span class="spacer" />
            <button class="primary" @click="act({ type: 'closeAnswers' })">
              {{ cur.kind === 'closest' ? 'Close and score' : 'Close and judge' }} <kbd>Space</kbd>
            </button>
          </div>
          <table v-if="Object.keys(cur.answers).length" class="final-table">
            <tbody>
              <tr v-for="(a, id) in cur.answers" :key="id">
                <td>{{ nameOf(id) }}</td>
                <td>
                  {{ a.text ?? a.number }}
                  <template v-if="cur.status === 'judging'">
                    <span v-if="clueMatches[id] === 'exact'" class="match ok-note">✓ matches</span>
                    <span v-else-if="clueMatches[id] === 'close'" class="match warn-note">≈ close</span>
                  </template>
                </td>
                <td v-if="cur.status === 'judging'" class="marks">
                  <button class="small" :class="{ ok: cur.marks[id] }" @click="act({ type: 'markAnswer', id, correct: true })">✓</button>
                  <button class="small" :class="{ bad: !cur.marks[id] }" @click="act({ type: 'markAnswer', id, correct: false })">✗</button>
                </td>
              </tr>
            </tbody>
          </table>
          <div v-if="cur.status === 'judging'" class="row">
            <span class="muted">Exact matches are ticked already; check the rest.</span>
            <span class="spacer" />
            <button class="primary big" @click="act({ type: 'finishJudging' })">Done: score them <kbd>Enter</kbd></button>
          </div>
        </div>

        <div v-else-if="cur.status === 'reading' || cur.status === 'closed'" class="row">
          <button class="primary big" @click="act({ type: 'openBuzzers', target: nextTarget() })">
            {{ cur.status === 'reading' ? 'Open buzzers' : 'Reopen buzzers' }} <kbd>Space</kbd>
          </button>
          <button @click="act({ type: 'revealAnswer' })">Nobody – reveal <kbd>R</kbd></button>
          <span v-if="cur.lockedOut.length" class="muted">Wrong: {{ cur.lockedOut.map(nameOf).join(', ') }}</span>
        </div>

        <div v-else-if="cur.status === 'opening' || cur.status === 'open'" class="row">
          <span class="waiting">
            {{ cur.status === 'opening' ? 'Opening…' : game.settings.openMode === 'instant' ? 'Quick draw – buzzers open…' : 'Buzzers open – waiting for a buzz…' }}
          </span>
          <span v-if="game.settings.buzzStyle === 'emoji' && cur.target !== null" class="target" title="Emoji players must tap">
            {{ BUZZ_EMOJIS[cur.target] }}
          </span>
          <span class="spacer" />
          <button @click="act({ type: 'closeBuzzers', now: Date.now() })">Close buzzers</button>
          <button @click="act({ type: 'revealAnswer' })">Time's up – reveal <kbd>R</kbd></button>
        </div>

        <div v-else-if="cur.status === 'answering'" class="stack">
          <div class="winner display">
            {{ nameOf(cur.buzzWinner) }} <small>is answering</small>
            <small v-if="cur.answerEndsAt" class="gold">{{ Math.max(0, Math.ceil((cur.answerEndsAt - clock) / 1000)) }} s</small>
          </div>
          <p v-if="cur.buzzOrder.length > 1" class="muted">📸 {{ photoFinishText(cur.buzzOrder, nameOf) }}</p>
          <div class="row">
            <button class="ok big" @click="act({ type: 'judge', correct: true })">Correct +{{ cur.value }} <kbd>C</kbd></button>
            <button class="bad big" @click="act({ type: 'judge', correct: false, target: nextTarget() })">
              Incorrect{{ wrongCost ? ` −${wrongCost}` : '' }} <kbd>X</kbd>
            </button>
          </div>
        </div>

        <div v-else-if="cur.status === 'revealed'" class="row">
          <span v-if="rightNames">{{ rightNames }} got it.</span>
          <span v-else class="muted">Nobody got it.</span>
          <span class="spacer" />
          <button class="primary big" @click="act({ type: 'returnToBoard' })">Back to board <kbd>Enter</kbd></button>
        </div>

        <p v-if="pub.current?.falseStarts.length" class="muted">
          Too early:
          {{ pub.current.falseStarts.map((f) => (f.points ? `${nameOf(f.playerId)} −${f.points}` : nameOf(f.playerId))).join(', ') }}
        </p>
      </div>

      <!-- Final -->
      <div v-else-if="game.phase.startsWith('final') && final && board?.final" class="panel stack">
        <div class="row">
          <span class="pill gold">Final round</span>
          <strong class="serif">{{ board.final.category }}</strong>
        </div>
        <p v-if="game.phase !== 'final_category' && game.phase !== 'final_wager'" class="clue serif">{{ board.final.clue }}</p>
        <div class="answer">
          <span class="muted">Answer</span>
          <strong class="gold serif">{{ board.final.answer }}</strong>
          <span v-if="board.final.notes" class="muted">Note: {{ board.final.notes }}</span>
          <ClueExtras :item="board.final" />
        </div>

        <table class="final-table">
          <thead>
            <tr><th>Player</th><th>Score</th><th>Wager</th><th>Answer</th><th>Result</th></tr>
          </thead>
          <tbody>
            <tr v-for="id in final.eligible" :key="id" :class="{ current: game.phase === 'final_judging' && id === judgingId }">
              <td>{{ nameOf(id) }}</td>
              <td>{{ game.players.find((p) => p.id === id)?.score }}</td>
              <td>{{ final.wagers[id] ?? '—' }}</td>
              <td>
                {{ final.answers[id] ?? '—' }}
                <span v-if="finalMatches[id] === 'exact'" class="match ok-note" title="Matches an accepted answer">✓ matches</span>
                <span v-else-if="finalMatches[id] === 'close'" class="match warn-note" title="Close to an accepted answer">≈ close</span>
              </td>
              <td>{{ final.results[id] === undefined ? '' : final.results[id] ? '✔' : '✘' }}</td>
            </tr>
          </tbody>
        </table>
        <p v-if="final.eligible.length === 0" class="muted">Nobody has a positive score, so nobody plays the final.</p>

        <div v-if="game.phase === 'final_category'" class="row">
          <button class="primary" @click="act({ type: 'openFinalWagers' })">Open wagers</button>
        </div>
        <div v-else-if="game.phase === 'final_wager'" class="row">
          <label class="inline">Answer time (s) <input v-model.number="finalSeconds" type="number" min="5" class="narrow" /></label>
          <button
            class="primary"
            @click="act({ type: 'showFinalClue', now: Date.now(), durationMs: (finalSeconds || 30) * 1000 })"
          >
            Show clue ({{ Object.keys(final.wagers).length }}/{{ final.eligible.length }} wagered)
          </button>
        </div>
        <div v-else-if="game.phase === 'final_answer'" class="row">
          <span class="value">{{ Math.max(0, Math.ceil(((final.answerEndsAt ?? 0) - clock) / 1000)) }}s</span>
          <span class="spacer" />
          <button class="primary" @click="act({ type: 'closeFinalAnswers' })">Close answers & judge</button>
        </div>
        <div v-else-if="game.phase === 'final_judging'" class="row">
          <template v-if="judgingId">
            <strong>{{ nameOf(judgingId) }}</strong>
            <span class="spacer" />
            <button v-if="!final.responseShown" class="primary" @click="act({ type: 'showFinalResponse' })">Reveal response</button>
            <template v-else>
              <button class="ok" @click="act({ type: 'judgeFinal', correct: true })">Correct</button>
              <button class="bad" @click="act({ type: 'judgeFinal', correct: false })">Incorrect</button>
            </template>
          </template>
          <template v-else>
            <span>All responses judged.</span>
            <span class="spacer" />
            <button class="primary" @click="act({ type: 'endGame' })">Finish game</button>
          </template>
        </div>
      </div>

      <!-- Game over -->
      <div v-else-if="game.phase === 'game_over'" class="panel stack">
        <h2>Game over</h2>
        <ol>
          <li v-for="p in pub.gameOver?.ranking" :key="p.playerId">{{ nameOf(p.playerId) }} — {{ p.score }}</li>
        </ol>
        <ul v-if="pub.gameOver?.awards.length" class="awards">
          <li v-for="a in pub.gameOver.awards" :key="a.key">
            {{ a.emoji }} <strong>{{ a.title }}</strong>: {{ a.playerIds.map(nameOf).join(' & ') }} <span class="muted">({{ a.detail }})</span>
          </li>
        </ul>
        <div class="row">
          <span class="muted">Download results:</span>
          <button class="small" @click="downloadResults('json')">JSON</button>
          <button class="small" @click="downloadResults('csv')">CSV (spreadsheet)</button>
        </div>
        <div class="row">
          <button class="primary" @click="confirmThen('Reset scores and go back to the lobby?', { type: 'resetToLobby' })">
            Play again (same players)
          </button>
          <RouterLink class="btn" to="/host">New room</RouterLink>
        </div>
      </div>

      <div v-if="canPause" class="row">
        <label class="inline">
          Break
          <select v-model.number="pauseMinutes">
            <option :value="0">no timer</option>
            <option v-for="m in [5, 10, 15]" :key="m" :value="m">{{ m }} min</option>
          </select>
        </label>
        <input v-model="pauseMessage" maxlength="80" placeholder="Message on the TV (optional)" />
        <button class="small" @click="togglePause"><Icon name="pause" /> Take a break <kbd>P</kbd></button>
      </div>
    </section>

    <aside class="panel stack players">
      <h3>Players ({{ game.players.length }})</h3>
      <div v-for="p in game.players" :key="p.id" class="player" :class="{ answering: cur?.buzzWinner === p.id }">
        <div class="row">
          <span class="dot" :class="{ on: connectedIds.has(p.id) }" :title="connectedIds.has(p.id) ? 'Connected' : 'Not seen recently'" />
          <strong class="pname">{{ p.name }}</strong>
          <span class="spacer" />
          <span class="value">{{ p.score }}</span>
        </div>
        <div class="row tools">
          <button
            class="small"
            :class="{ primary: game.control === p.id }"
            title="Give control (picks next clue)"
            @click="act({ type: 'setControl', id: p.id })"
          >
            ★
          </button>
          <input v-model.number="adjust[p.id]" type="number" class="narrow" placeholder="±pts" />
          <button class="small" title="Add points" @click="applyAdjust(p.id, 1)">+</button>
          <button class="small" title="Subtract points" @click="applyAdjust(p.id, -1)">−</button>
          <span class="spacer" />
          <button class="ghost icon-only" title="Rename" aria-label="Rename" @click="rename(p.id)"><Icon name="edit" /></button>
          <button class="ghost icon-only" title="Remove" aria-label="Remove" @click="kick(p.id)"><Icon name="close" /></button>
        </div>
      </div>
      <p v-if="game.players.length === 0" class="muted">Waiting for players to join…</p>
      <p class="muted keys">Keys: Space open · C correct · X incorrect · R reveal · Enter board · P break · Z undo</p>
    </aside>
  </main>
</template>

<style scoped>
.host {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 320px;
  grid-template-rows: auto 1fr;
  gap: 1rem;
  padding: 12px 16px;
  min-height: 100vh;
  align-items: start;
}
.topbar {
  grid-column: 1 / -1;
}
.title {
  font-size: 1.3em;
}
.code {
  letter-spacing: 0.1em;
}
@media (max-width: 900px) {
  .host {
    grid-template-columns: 1fr;
  }
}
.lobby {
  display: grid;
  grid-template-columns: 1fr auto;
  gap: 1rem;
  align-items: start;
}
@media (max-width: 600px) {
  .lobby {
    grid-template-columns: 1fr;
  }
}
.clue {
  font-size: 1.5rem;
  margin: 0;
}
.answer {
  display: flex;
  gap: 0.8em;
  align-items: baseline;
  flex-wrap: wrap;
  background: var(--field-bg);
  padding: 0.7em 1em;
  border-radius: 8px;
  font-size: 1.2rem;
}
.winner {
  font-size: 2.2rem;
  font-weight: 800;
  color: var(--gold);
}
.winner small {
  font-size: 1rem;
  color: var(--muted);
  font-weight: 400;
}
.target {
  font-size: 2rem;
  line-height: 1;
}
.hits {
  margin: 0;
  font-size: 1.2rem;
}
.waiting {
  font-size: 1.2rem;
  color: var(--gold);
}
button.big {
  font-size: 1.15rem;
  padding: 0.8em 1.4em;
}
.narrow {
  width: 6.5em;
}
.settings {
  border: 1px solid var(--panel-2);
  border-radius: 8px;
  padding: 0.6rem 0.9rem;
  margin: 0;
}
.settings legend {
  padding: 0 0.3em;
  font-weight: 700;
}
.choices {
  display: grid;
  gap: 0.2rem;
}
.indent {
  margin-left: 1.6em;
}
.settings .hint {
  margin: 0;
  font-size: 0.9em;
}
.players {
  position: sticky;
  top: 12px;
}
.player {
  background: var(--panel-2);
  border-radius: 8px;
  padding: 0.5rem 0.6rem;
  display: grid;
  gap: 0.4rem;
  border: 2px solid transparent;
}
.player.answering {
  border-color: var(--gold);
}
.pname {
  overflow-wrap: anywhere;
}
.tools {
  gap: 0.3rem;
}
.tools input {
  padding: 0.25em 0.4em;
}
.dot {
  width: 0.6em;
  height: 0.6em;
  border-radius: 50%;
  background: var(--bad);
}
.dot.on {
  background: var(--ok);
}
.keys {
  font-size: 0.8em;
}
.awards {
  margin: 0;
  padding-left: 1.2em;
}
.marks {
  white-space: nowrap;
}
.match {
  font-size: 0.85em;
  margin-left: 0.4em;
  white-space: nowrap;
}
.final-table {
  width: 100%;
  border-collapse: collapse;
}
.final-table th,
.final-table td {
  text-align: left;
  padding: 0.35em 0.5em;
  border-bottom: 1px solid var(--panel-2);
}
.final-table tr.current {
  background: var(--panel-2);
}
</style>
