import {
  addProject,
  getProject,
  inspectLibrary,
  parseComposition,
  serializeComposition,
  serializeLibrary,
  type ProjectLibrary,
} from '@ic/shared';

interface JsonFile {
  name: string;
  text: string;
}

type ImportResult =
  | { ok: true; library: ProjectLibrary; message: string }
  | { ok: false; message: string };

/** 单工程和旧库文件共用导入入口。先完整校验，再分配新标识追加，保留导入库里的当前选择。 */
export function appendImport(library: ProjectLibrary, file: JsonFile): ImportResult {
  let raw: unknown;
  try {
    raw = JSON.parse(file.text);
  } catch {
    return { ok: false, message: `无法读取「${file.name}」，请检查 JSON 格式` };
  }
  let message: string;
  if (raw && typeof raw === 'object' && 'projects' in raw) {
    const result = inspectLibrary(raw);
    if (result.kind !== 'ok' || !result.library) {
      return { ok: false, message: result.issues[0]?.message ?? result.message ?? '工程文件无效' };
    }
    const source = result.library;
    if (!source.projects.length) return { ok: false, message: '文件中没有可导入的工程' };
    for (const item of source.projects) {
      library = addProject(library, item.composition, { makeCurrent: item.projectId === source.currentProjectId }).library;
    }
    message = `已导入 ${source.projects.length} 个工程`;
  } else {
    const result = parseComposition(raw);
    if (!result.ok) return { ok: false, message: result.message };
    library = addProject(library, result.project).library;
    message = `已导入「${result.project.title || '未命名作品'}」`;
  }
  return { ok: true, message, library };
}

export function exportProject(library: ProjectLibrary, id: string | null): void {
  const item = getProject(library, id);
  if (item) downloadJson(serializeComposition(item.composition), `${safeFileName(item.composition.title)}.v2.json`);
}

export function exportLibrary(library: ProjectLibrary): void {
  downloadJson(serializeLibrary(library), 'ib-composer-library.json');
}

export function downloadJson(text: string, fileName: string): void {
  const blob = new Blob([text], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function safeFileName(title: string): string {
  return title.replace(/[\\/:*?"<>|]/g, '_') || 'composition';
}

export function pickJsonFile(): Promise<JsonFile | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'application/json,.json';
    input.oncancel = () => resolve(null);
    input.onchange = () => {
      const file = input.files?.[0];
      if (!file) {
        resolve(null);
        return;
      }
      const reader = new FileReader();
      reader.onload = () => resolve({ name: file.name, text: String(reader.result) });
      reader.onerror = () => resolve(null);
      reader.readAsText(file);
    };
    input.click();
  });
}
