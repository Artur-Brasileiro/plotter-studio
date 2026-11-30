import type { PlotDocument } from "../core/document";
import { deserializeDocument, serializeDocument, type ProjectFileV1 } from "../core/project";
import { cleanName, copyName, strokeCount, workFile, type WorkFileV1, type WorkMeta } from "../core/works";
import { kvDelete, kvGet, kvList, kvSet } from "./kv";

/** Onde os trabalhos ficam (IndexedDB do navegador; nos testes, um Map) */
export interface WorksBackend {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  del(key: string): Promise<void>;
  list<T>(prefix: string): Promise<T[]>;
}

const indexedDbBackend: WorksBackend = { get: kvGet, set: kvSet, del: kvDelete, list: kvList };

const META = "work-meta:";
const DOC = "work-doc:";

/**
 * A galeria "Meus trabalhos" no armazenamento do navegador. Cada trabalho são duas entradas: a ficha
 * (nome, datas, miniatura, contagens), que a lista lê toda de uma vez, e os desenhos, lidos só ao abrir.
 * Os desenhos são gravados ANTES da ficha: uma ficha na lista sempre tem desenhos atrás dela.
 */
export class WorksStore {
  constructor(
    private readonly backend: WorksBackend = indexedDbBackend,
    private readonly now: () => Date = () => new Date(),
    private readonly newId: () => string = () => crypto.randomUUID(),
  ) {}

  /** Os trabalhos, do mais recente para o mais antigo */
  async list(): Promise<WorkMeta[]> {
    const all = await this.backend.list<WorkMeta>(META);
    return all.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  /** Guarda a mesa. Com `id` de um trabalho que existe, atualiza ele (mantém a data de criação); sem, cria um novo. */
  async save(doc: PlotDocument, opts: { name: string; thumb?: string; id?: string; createdAt?: string }): Promise<WorkMeta> {
    const at = this.now().toISOString();
    const old = opts.id ? await this.backend.get<WorkMeta>(META + opts.id) : undefined;
    const id = old?.id ?? opts.id ?? this.newId();
    const meta: WorkMeta = {
      id,
      name: cleanName(opts.name),
      createdAt: old?.createdAt ?? opts.createdAt ?? at,
      updatedAt: at,
      ...(opts.thumb ? { thumb: opts.thumb } : {}),
      drawings: doc.drawings.length,
      strokes: strokeCount(doc),
    };
    await this.backend.set(DOC + id, serializeDocument(doc, this.now()));
    await this.backend.set(META + id, meta);
    return meta;
  }

  /** Os desenhos de um trabalho. Trabalho que não existe → undefined; guardado com defeito → lança Error. */
  async load(id: string): Promise<PlotDocument | undefined> {
    const data = await this.backend.get<unknown>(DOC + id);
    return data === undefined ? undefined : deserializeDocument(data);
  }

  async rename(id: string, name: string): Promise<WorkMeta | undefined> {
    const old = await this.backend.get<WorkMeta>(META + id);
    if (!old) return undefined;
    const meta = { ...old, name: cleanName(name), updatedAt: this.now().toISOString() };
    await this.backend.set(META + id, meta);
    return meta;
  }

  /** Uma cópia independente, com o nome "… (cópia)". Mexer numa não muda a outra. */
  async duplicate(id: string): Promise<WorkMeta | undefined> {
    const old = await this.backend.get<WorkMeta>(META + id);
    const data = await this.backend.get<ProjectFileV1>(DOC + id);
    if (!old || data === undefined) return undefined;
    const names = (await this.list()).map((m) => m.name);
    const at = this.now().toISOString();
    const meta: WorkMeta = { ...old, id: this.newId(), name: copyName(old.name, names), createdAt: at, updatedAt: at };
    await this.backend.set(DOC + meta.id, data);
    await this.backend.set(META + meta.id, meta);
    return meta;
  }

  async remove(id: string): Promise<void> {
    await this.backend.del(META + id);
    await this.backend.del(DOC + id);
  }

  /** O arquivo para baixar (backup ou levar para outro computador) */
  async exportFile(id: string): Promise<WorkFileV1 | undefined> {
    const meta = await this.backend.get<WorkMeta>(META + id);
    const data = await this.backend.get<ProjectFileV1>(DOC + id);
    return meta && data ? workFile(meta, data) : undefined;
  }
}
