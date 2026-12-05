<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { VueDraggable } from 'vue-draggable-plus'
import { useRoute } from 'vue-router'
import { uid } from '../db/schema'
import type { Category, CategoryKind, MerchantRule } from '../db/types'
import { countCategoryUsage, deleteCategory, moveCategory, reorder, saveCategory } from '../db/repo'
import { getRules, setRules } from '../io/rules'
import { useBook } from '../composables/useBook'
import { useUi } from '../stores/ui'
import TopBar from '../components/TopBar.vue'
import Sheet from '../components/Sheet.vue'
import IconPicker from '../components/IconPicker.vue'
import CatIcon from '../components/CatIcon.vue'

const ui = useUi()
const { categories } = useBook()
const kind = ref<CategoryKind>('expense')
const showHidden = ref(false)
const COLORS = ['#e8a87c', '#85a8c9', '#c39bd3', '#7fb59a', '#e6b450', '#d98c9f', '#8fb4a8', '#b8a07e', '#9aa6d6', '#c9a27e']

const tops = computed(() => categories.value.filter((c) => c.kind === kind.value && !c.parentId && (showHidden.value || !c.hidden)))
const childrenOf = (id: string) => categories.value.filter((c) => c.parentId === id && (showHidden.value || !c.hidden))
const selectedId = ref<string>()
const selectedTop = computed(() => tops.value.find((c) => c.id === selectedId.value) ?? tops.value[0])

// 自動歸類關鍵字規則（麻布風格）
const rules = ref<MerchantRule[]>([])
const newKeyword = ref('')
onMounted(async () => {
  rules.value = await getRules(ui.bookId)
})
const editRules = computed(() => (edit.value ? rules.value.filter((r) => r.categoryId === edit.value!.id) : []))
async function addRuleKeyword() {
  const kw = newKeyword.value.trim()
  if (!kw || !edit.value) return
  if (rules.value.some((r) => r.keyword.toLowerCase() === kw.toLowerCase() && r.categoryId === edit.value!.id)) {
    newKeyword.value = ''
    return
  }
  rules.value = [{ keyword: kw, categoryId: edit.value.id }, ...rules.value]
  await setRules(ui.bookId, rules.value)
  newKeyword.value = ''
}
async function removeRuleKeyword(keyword: string, categoryId: string) {
  rules.value = rules.value.filter((r) => !(r.keyword === keyword && r.categoryId === categoryId))
  await setRules(ui.bookId, rules.value)
}

// 拖曳用的本地清單，資料庫更新時跟著重建
const topList = ref<Category[]>([])
const kidList = ref<Category[]>([])
watch(tops, (v) => {
  topList.value = [...v]
  if (v.length && (!selectedId.value || !v.some((c) => c.id === selectedId.value))) {
    selectedId.value = v[0].id
  }
}, { immediate: true })
watch(() => (selectedTop.value ? childrenOf(selectedTop.value.id) : []), (v) => (kidList.value = [...v]), { immediate: true })
const saveTops = () => reorder('categories', topList.value)
const saveKids = () => reorder('categories', kidList.value)

// 編輯
const edit = ref<Category | null>(null)
const showIcons = ref(false)
function openNew(parent?: Category) {
  const siblings = parent ? childrenOf(parent.id) : tops.value
  edit.value = {
    id: uid(),
    bookId: ui.bookId,
    kind: kind.value,
    parentId: parent?.id,
    name: '',
    icon: parent?.icon ?? '📦',
    color: parent?.color ?? COLORS[tops.value.length % COLORS.length],
    sortOrder: siblings.length,
    updatedAt: 0,
  }
}
const parentOptions = computed(() => tops.value.filter((c) => c.id !== edit.value?.id))
const isCustomColor = computed(() => !!edit.value && !COLORS.includes(edit.value.color))
const isNew = computed(() => !!edit.value && !categories.value.some((c) => c.id === edit.value!.id))
async function commit() {
  const c = edit.value!
  if (!c.name.trim()) return ui.notify('請輸入名稱')
  const orig = categories.value.find((x) => x.id === c.id)
  const parent = categories.value.find((x) => x.id === c.parentId)
  if (orig && orig.parentId !== c.parentId) {
    // 換大類：先存其他欄位，再搬
    await saveCategory({ ...c, parentId: orig.parentId, name: c.name.trim() })
    const r = await moveCategory(c.id, c.parentId)
    if (r === 'has-children') return ui.notify('底下還有子分類，請先把子分類移到別的大類')
    if (r !== 'ok') return ui.notify('沒辦法移動這個分類')
    edit.value = null
    return
  }
  await saveCategory({ ...c, name: c.name.trim(), color: parent ? parent.color : c.color })
  // 改大類顏色時，子類一起換
  if (!c.parentId) for (const ch of childrenOf(c.id)) if (ch.color !== c.color) await saveCategory({ ...ch, color: c.color })
  edit.value = null
}
// 從記一筆的編輯模式進來：?edit=分類id 直接開編輯，?new=expense|income 開新增
const route = useRoute()
const stopWatch = watch(
  categories,
  (list) => {
    if (!list.length) return
    const q = route.query
    if (q.new === 'expense' || q.new === 'income') {
      kind.value = q.new
      openNew()
    } else if (q.edit) {
      const c = list.find((x) => x.id === q.edit)
      if (!c) return
      kind.value = c.kind
      edit.value = { ...c }
    } else return
    queueMicrotask(() => stopWatch())
  },
  { immediate: true },
)

async function toggleHidden() {
  const c = edit.value!
  await saveCategory({ ...c, hidden: !c.hidden })
  edit.value = null
}
const deleteConfirm = ref<{ id: string; name: string; ids: string[]; childrenCount: number; usedCount: number } | null>(null)
const migrateTargetId = ref('')
const migrateOptions = computed(() => {
  if (!deleteConfirm.value) return []
  const excluded = new Set(deleteConfirm.value.ids)
  return categories.value.filter((c) => c.kind === kind.value && !c.parentId && !c.hidden && !excluded.has(c.id))
})

async function cleanupRulesFor(ids: string[]) {
  const set = new Set(ids)
  const next = rules.value.filter((r) => !set.has(r.categoryId))
  if (next.length !== rules.value.length) {
    rules.value = next
    await setRules(ui.bookId, next)
  }
}

async function remove() {
  const c = edit.value!
  const usage = await countCategoryUsage(c.id)
  if (usage.usedCount === 0 && usage.childrenCount === 0) {
    await deleteCategory(c.id)
    await cleanupRulesFor(usage.ids)
    ui.notify('已刪除')
    edit.value = null
    return
  }
  deleteConfirm.value = { id: c.id, name: c.name, ...usage }
  migrateTargetId.value = migrateOptions.value[0]?.id ?? ''
}

async function confirmDelete(mode: 'delete' | 'migrate' | 'hide') {
  const d = deleteConfirm.value
  if (!d) return
  if (mode === 'hide') {
    await deleteCategory(d.id, { forceHide: true })
    ui.notify('已隱藏分類')
  } else if (mode === 'migrate') {
    if (!migrateTargetId.value) return ui.notify('請選擇要轉移到的分類')
    await deleteCategory(d.id, { migrateToId: migrateTargetId.value })
    await cleanupRulesFor(d.ids)
    ui.notify('已轉移紀錄並刪除分類')
  } else {
    await deleteCategory(d.id)
    await cleanupRulesFor(d.ids)
    ui.notify('已刪除分類')
  }
  deleteConfirm.value = null
  edit.value = null
}
</script>

<template>
  <main class="page no-nav">
    <TopBar title="分類管理" back>
      <button class="icon-btn" aria-label="新增大類" @click="openNew()">＋</button>
    </TopBar>
    <div class="seg" style="margin-bottom: 8px">
      <button :class="{ on: kind === 'expense' }" @click="kind = 'expense'">支出</button>
      <button :class="{ on: kind === 'income' }" @click="kind = 'income'">收入</button>
    </div>
    <label class="small muted hidden-toggle"><input v-model="showHidden" type="checkbox" /> 顯示已隱藏</label>

    <!-- MOZE 風格雙欄分類管理 -->
    <div class="moze-mgr card">
      <div class="mgr-left">
        <div class="mgr-head">
          <span class="small muted">大類</span>
          <button type="button" class="mini-add" @click="openNew()">＋</button>
        </div>
        <VueDraggable v-model="topList" class="mgr-scroll" handle=".handle" :animation="150" :force-fallback="true" @end="saveTops">
          <div
            v-for="c in topList"
            :key="c.id"
            class="mgr-item"
            :class="{ on: selectedTop?.id === c.id, muted: c.hidden }"
            @click="selectedId = c.id"
          >
            <button type="button" class="icon-tap" @click.stop="edit = { ...c }"><CatIcon :icon="c.icon" :color="c.color" :size="30" /></button>
            <span class="mgr-name">{{ c.name }}</span>
            <span class="handle" aria-label="拖曳排序" @click.stop>≡</span>
          </div>
        </VueDraggable>
      </div>

      <div class="mgr-right">
        <div v-if="selectedTop" class="mgr-head">
          <button type="button" class="plain mgr-title" @click="edit = { ...selectedTop }">
            {{ selectedTop.name }} <span class="small muted">✎</span>
          </button>
          <button type="button" class="mini-add" @click="openNew(selectedTop)">＋ 子類</button>
        </div>
        <VueDraggable v-if="selectedTop && kidList.length" v-model="kidList" class="mgr-scroll" handle=".handle" :animation="150" :force-fallback="true" @end="saveKids">
          <div
            v-for="ch in kidList"
            :key="ch.id"
            class="mgr-item"
            :class="{ muted: ch.hidden }"
            @click="edit = { ...ch }"
          >
            <CatIcon :icon="ch.icon" :color="ch.color" :size="28" />
            <span class="mgr-name">{{ ch.name }}<span v-if="ch.hidden" class="badge" style="margin-left: 4px">隱藏</span></span>
            <span class="handle" aria-label="拖曳排序" @click.stop>≡</span>
          </div>
        </VueDraggable>
        <div v-else class="mgr-empty small muted">
          尚無子分類，點右上「＋ 子類」新增
        </div>
      </div>
    </div>
    <p class="help" style="margin-top: 10px">點左側大類切換右側子分類；點圖示或大類名稱可編輯、設定自動歸類關鍵字；按住 ≡ 可拖曳排序。</p>

    <Sheet v-if="edit" :title="isNew ? (edit.parentId ? '新增子分類' : '新增分類') : '編輯分類'" @close="edit = null">
      <div class="list">
        <div class="field">
          <button class="icon-tap" @click="showIcons = true"><CatIcon :icon="edit.icon" :color="edit.color" :size="44" /></button>
          <input v-model="edit.name" placeholder="名稱" maxlength="12" />
        </div>
        <div class="field">
          <label>所屬大類</label>
          <select v-model="edit.parentId">
            <option :value="undefined">（無，當作大類）</option>
            <option v-for="p in parentOptions" :key="p.id" :value="p.id">{{ p.name }}</option>
          </select>
        </div>
        <div v-if="!edit.parentId" class="field">
          <label>顏色</label>
          <div class="color-dots">
            <button v-for="col in COLORS" :key="col" :class="{ on: edit.color === col }" :style="{ background: col }" :aria-label="col" @click="edit.color = col" />
            <label class="custom" :class="{ on: isCustomColor }" :style="isCustomColor ? { background: edit.color } : undefined" aria-label="自訂顏色">
              <input v-model="edit.color" type="color" />
            </label>
          </div>
        </div>
        <div v-if="!isNew" class="rule-box">
          <div class="small muted" style="margin-bottom: 6px">自動歸類關鍵字（輸入備註或通知含此字詞時自動選中）</div>
          <div class="rule-row">
            <input v-model="newKeyword" placeholder="例如：星巴克、Uber" maxlength="30" @keydown.enter.prevent="addRuleKeyword" />
            <button type="button" class="btn ghost" style="flex: none; padding: 6px 12px" @click="addRuleKeyword">加入</button>
          </div>
          <div v-if="editRules.length" class="rule-chips">
            <span v-for="r in editRules" :key="r.keyword" class="chip rule-chip">
              {{ r.keyword }}
              <button type="button" class="plain" aria-label="移除" @click="removeRuleKeyword(r.keyword, r.categoryId)">✕</button>
            </span>
          </div>
        </div>
      </div>
      <button class="btn block" @click="commit">儲存</button>
      <div v-if="!isNew" class="sheet-actions">
        <button class="btn ghost" @click="toggleHidden">{{ edit.hidden ? '取消隱藏' : '隱藏' }}</button>
        <button class="btn danger" @click="remove">刪除</button>
      </div>
    </Sheet>
    <IconPicker v-if="showIcons && edit" v-model="edit.icon" :name="edit.name" :color="edit.color" @close="showIcons = false" />

    <Sheet v-if="deleteConfirm" :title="`刪除「${deleteConfirm.name}」`" @close="deleteConfirm = null">
      <template v-if="deleteConfirm.usedCount === 0">
        <p class="help" style="margin: 0 4px 14px">
          確定要徹底刪除「{{ deleteConfirm.name }}」及其底下的 {{ deleteConfirm.childrenCount }} 個子分類嗎？這些分類目前沒有任何交易紀錄。
        </p>
        <div class="sheet-actions">
          <button class="btn ghost" @click="deleteConfirm = null">取消</button>
          <button class="btn danger" @click="confirmDelete('delete')">確定刪除</button>
        </div>
      </template>
      <template v-else>
        <p class="help" style="margin: 0 4px 12px">
          「{{ deleteConfirm.name }}」<template v-if="deleteConfirm.childrenCount">（含子分類）</template>共有 {{ deleteConfirm.usedCount }} 筆交易或週期使用。你可以將這些紀錄轉移到其他分類後徹底刪除，或僅隱藏此分類。
        </p>
        <div v-if="migrateOptions.length" class="list" style="margin-bottom: 12px">
          <div class="field">
            <label>轉移紀錄到</label>
            <select v-model="migrateTargetId">
              <option v-for="p in migrateOptions" :key="p.id" :value="p.id">{{ p.name }}</option>
            </select>
          </div>
        </div>
        <div class="sheet-actions">
          <button v-if="migrateOptions.length" class="btn danger" @click="confirmDelete('migrate')">轉移並刪除</button>
          <button class="btn ghost" @click="confirmDelete('hide')">改為隱藏</button>
        </div>
      </template>
    </Sheet>
  </main>
</template>

<style scoped>
.hidden-toggle { display: flex; align-items: center; gap: 6px; margin: 0 4px 10px; justify-content: flex-end; }
.plain { border: 0; background: transparent; padding: 0; color: inherit; font: inherit; }
.left { text-align: left; }
.emoji.plain { background: var(--surface-2); }
.child { padding-left: 34px; }
.grp > .row + div { border-top: 1px solid var(--border); }
.grp + .grp { border-top: 1px solid var(--border); }
.handle { flex: none; width: 34px; height: 34px; display: grid; place-items: center; color: var(--muted); font-size: 1.25rem; cursor: grab; touch-action: none; user-select: none; -webkit-user-select: none; }
.sortable-ghost { opacity: 0.4; }
.custom { position: relative; width: 26px; height: 26px; border-radius: 50%; border: 2px solid transparent; background: conic-gradient(#e8786b, #e6b450, #7fb59a, #85a8c9, #c39bd3, #e8786b); }
.custom.on { border-color: var(--text); }
.custom input { position: absolute; inset: 0; width: 100%; height: 100%; opacity: 0; padding: 0; border: 0; cursor: pointer; }
.icon-pick { border: 0; flex: none; font-size: 1.25rem; }
.sheet-actions { display: flex; gap: 8px; margin-top: 8px; }
.sheet-actions .btn { flex: 1; }
.moze-mgr { display: grid; grid-template-columns: 44% 56%; padding: 0; overflow: hidden; height: calc(100vh - 230px); min-height: 360px; }
.mgr-left { display: flex; flex-direction: column; border-right: 1px solid var(--border); background: var(--surface-2); min-height: 0; }
.mgr-right { display: flex; flex-direction: column; min-height: 0; }
.mgr-head { display: flex; align-items: center; justify-content: space-between; padding: 10px 10px 8px; border-bottom: 1px solid var(--border); }
.mgr-title { font-weight: 600; font-size: 0.9375rem; text-align: left; }
.mini-add { border: 0; background: color-mix(in srgb, var(--accent) 14%, transparent); color: var(--accent); font: inherit; font-size: 0.8125rem; font-weight: 600; border-radius: 8px; padding: 4px 8px; }
.mgr-scroll { flex: 1; overflow-y: auto; padding: 4px; }
.mgr-item { display: flex; align-items: center; gap: 8px; padding: 7px 6px; border-radius: 10px; cursor: pointer; }
.mgr-item.on { background: var(--surface); font-weight: 600; box-shadow: 0 1px 3px rgba(0, 0, 0, 0.06); }
.mgr-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 0.875rem; }
.mgr-empty { flex: 1; display: grid; place-items: center; text-align: center; padding: 16px; }
.rule-box { padding: 10px 12px; border-top: 1px solid var(--border); }
.rule-row { display: flex; gap: 6px; }
.rule-row input { flex: 1; min-width: 0; border: 1px solid var(--border); border-radius: 8px; padding: 6px 10px; background: var(--surface-2); font-size: 1rem; }
.rule-chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
.rule-chip { display: inline-flex; align-items: center; gap: 6px; font-size: 0.8125rem; }
</style>
