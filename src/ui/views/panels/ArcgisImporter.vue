<script setup>
import { computed, onBeforeUnmount, ref } from 'vue';
import { t } from '../../../i18n/index.js';
import UiButton from '../../kit/UiButton.vue';
import UiCheckbox from '../../kit/UiCheckbox.vue';

const props = defineProps({ controls: { type: Object, required: true } });
const open = ref(false);
const url = ref('');
const result = ref(null);
const history = ref([]);
const selected = ref([]);
const accepted = ref(false);
const busy = ref(false);
const message = ref('');
const failures = ref([]);
let request = null;
const selectedCount = computed(() => selected.value.length);

function changeUrl(event) {
  url.value = event.target.value;
  if (result.value) history.value.push(result.value);
  result.value = null;
  selected.value = [];
  accepted.value = false;
  failures.value = [];
  message.value = '';
}
function toggle(layer, checked) {
  selected.value = checked
    ? [...new Set([...selected.value, layer.url])]
    : selected.value.filter(value => value !== layer.url);
}
function back() {
  if (busy.value || !history.value.length) return;
  result.value = history.value.pop();
  url.value = result.value.url;
  selected.value = [];
  accepted.value = false;
  failures.value = [];
  message.value = result.value.children.length || result.value.layers.length
    ? '' : t('This directory contains no publicly listed services.');
}
async function discover(target = url.value) {
  request?.abort();
  const current = new AbortController();
  request = current;
  const previous = result.value;
  if (previous && previous.url !== target) history.value.push(previous);
  url.value = target;
  result.value = null;
  selected.value = [];
  accepted.value = false;
  failures.value = [];
  message.value = '';
  busy.value = true;
  try {
    const found = await props.controls.discoverImport(target, { signal: current.signal });
    if (current.signal.aborted) return;
    result.value = found;
    url.value = found.url;
    if (!found.children.length && !found.layers.length)
      message.value = t('This directory contains no publicly listed services.');
  } catch (error) {
    if (!current.signal.aborted) message.value = String(error?.message || error);
  } finally {
    if (request === current) { busy.value = false; request = null; }
  }
}
async function add() {
  if (!accepted.value || busy.value || !selectedCount.value) return;
  const current = new AbortController();
  request = current;
  busy.value = true;
  failures.value = [];
  let added = 0;
  const targets = [...selected.value];
  try {
    for (const target of targets) {
      if (current.signal.aborted) break;
      try {
        await props.controls.importArcgis(target, { signal: current.signal, acceptedTerms: true });
        if (current.signal.aborted) break;
        added++;
        selected.value = selected.value.filter(v => v !== target);
      } catch (error) {
        if (current.signal.aborted) break;
        const name = result.value?.layers.find(l => l.url === target)?.name || target;
        failures.value.push(name + ': ' + String(error?.message || error));
      }
    }
    if (!current.signal.aborted) message.value = t('Imported {count} temporary layers.', { count: added });
  } finally {
    if (request === current) { busy.value = false; request = null; }
  }
}
onBeforeUnmount(() => request?.abort());
</script>

<template>
  <section class="data-library-importer" aria-label="ArcGIS importer">
    <UiButton variant="action" :pressed="open" :disabled="busy" @click="open = !open">
      {{ t('Import ArcGIS source') }}
    </UiButton>
    <div v-if="open" class="data-library-importer-body">
      <p>{{ t('Public ArcGIS REST services only. Imported layers disappear on page reload.') }}</p>
      <form class="data-library-importer-form" @submit.prevent="discover()">
        <label class="data-library-field">
          <span>{{ t('ArcGIS URL') }}</span>
          <input :value="url" @input="changeUrl" type="url" required class="panel-surface-control"
            placeholder="https://…/arcgis/rest/services" :disabled="busy" />
        </label>
        <UiButton variant="primary" type="submit" :disabled="busy || !url.trim()">
          {{ t('Discover') }}
        </UiButton>
      </form>
      <UiButton v-if="history.length" variant="action" :disabled="busy" @click="back">
        {{ t('Back') }}
      </UiButton>
      <p v-if="busy" role="status">{{ t('Working…') }}</p>
      <template v-if="result">
        <div v-if="result.children.length" class="data-library-importer-results">
          <div v-for="child in result.children" :key="child.url" class="data-library-importer-layer">
            <UiButton variant="action" :disabled="busy || !child.supported" @click="discover(child.url)">
              {{ child.name }} · {{ child.kind }}{{ child.supported ? '' : ' · ' + t('Unsupported') }}
            </UiButton>
            <a :href="child.url" target="_blank" rel="noopener noreferrer">{{ t('Source') }}</a>
          </div>
        </div>
        <div v-if="result.layers.length" class="data-library-importer-results">
          <div v-for="layer in result.layers" :key="layer.url" class="data-library-importer-layer">
            <UiCheckbox
              :model-value="selected.includes(layer.url)"
              :input-attrs="{ disabled: busy || !layer.supported }"
              @update:model-value="toggle(layer, $event)">
              <span>{{ layer.name }}{{ layer.kind ? ' · ' + layer.kind : '' }}{{ layer.supported ? '' : ' · ' + t('Unsupported') }}</span>
            </UiCheckbox>
            <a :href="layer.url" target="_blank" rel="noopener noreferrer">{{ t('Source') }}</a>
          </div>
        </div>
        <p v-if="result.copyright">{{ result.copyright }}</p>
        <template v-if="result.layers.some(l => l.supported)">
          <UiCheckbox v-model="accepted" :input-attrs="{ disabled: busy }">
            {{ t('I have reviewed the provider terms and have permission to use the selected data.') }}
          </UiCheckbox>
          <UiButton variant="primary" :disabled="busy || !accepted || !selectedCount" @click="add">
            {{ t('Add selected layers') }} ({{ selectedCount }})
          </UiButton>
        </template>
      </template>
      <p v-if="message" role="status">{{ message }}</p>
      <p v-for="failure in failures" :key="failure" role="alert">{{ failure }}</p>
    </div>
  </section>
</template>
