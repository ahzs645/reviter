/**
 * The class schema of `Formats/Latest`, as RvtIO's writers read it.
 *
 * Ports `src/RvtIO/Parsing/TfSchemaReader.cs` (the stream grammar and the
 * `SchemaDocument` model), `FormatsSchema.cs` and `SchemaRelease.cs` (MIT,
 * copyright (c) 2026 mahach666; see THIRD-PARTY-NOTICES.md). Not ported: the
 * shipped 2022 table and the JSON dump.
 *
 *   stream  := { 0x0000, name16, body }  zero padding   (implicit class id = counter++, from 12)
 *   body    := typeref(base) u32(version) u32(fieldCount) field* [u32(n) n*GUID16]
 *   typeref := u16 v ; v & 0x8000: new class id v & 0x7FFF (= counter), 0x0000, name16, body
 *              else a back reference to an already registered id (0 = none)
 *   field   := u32 nameLen name core
 *   core    := u8 type, u8 mods, u16 extra, [mods>>4 == 1: u32 fixedCount],
 *              [type 14 and mods & 0xF == 0: typeref (twice inside template arguments)],
 *              [type 13: u32 argCount, argCount * (0x20, core)]
 */

import { readPagedGzipStream } from "./paged-gzip-stream.ts";
import type { RvtRoot } from "./root.ts";

export type SchemaField = {
  name: string;
  type: number;
  mods: number;
  extra: number;
  fixed: number | null;
  ref: number | null;
  ref2: number | null;
  args: SchemaField[] | null;
  /** `(extra & 2) == 0`. */
  stored: boolean;
};

export type SchemaClass = {
  id: number;
  name: string;
  base: number;
  version: number;
  fields: SchemaField[];
  guids: string[];
};

export class SchemaDocument {
  guidLists = true;
  classes: SchemaClass[] = [];
  private byIdCache: Map<number, SchemaClass> | null = null;
  get byId(): Map<number, SchemaClass> {
    if (!this.byIdCache) {
      this.byIdCache = new Map();
      for (const entry of this.classes) if (!this.byIdCache.has(entry.id)) this.byIdCache.set(entry.id, entry);
    }
    return this.byIdCache;
  }
}

export function schemaField(
  name: string,
  type: number,
  mods: number,
  extra = 0,
  fixed: number | null = null,
  ref: number | null = null,
  ref2: number | null = null,
  args: SchemaField[] | null = null,
): SchemaField {
  return { name, type, mods, extra, fixed, ref, ref2, args, stored: (extra & 2) === 0 };
}

class Failure extends Error {}

class Reader {
  private o = 0;
  private counter = 12;
  private readonly order: (SchemaClass | null)[] = [];
  private readonly d: Uint8Array;
  private readonly view: DataView;
  private readonly guidLists: boolean;

  constructor(d: Uint8Array, guidLists: boolean) {
    this.d = d;
    this.view = new DataView(d.buffer, d.byteOffset, d.byteLength);
    this.guidLists = guidLists;
  }

  private u8(): number {
    if (this.o >= this.d.length) throw new Failure(`end of stream at ${this.o.toString(16)}`);
    return this.d[this.o++]!;
  }
  private u16(): number {
    if (this.o + 2 > this.d.length) throw new Failure(`end of stream at ${this.o.toString(16)}`);
    this.o += 2;
    return this.view.getUint16(this.o - 2, true);
  }
  private u32(): number {
    if (this.o + 4 > this.d.length) throw new Failure(`end of stream at ${this.o.toString(16)}`);
    this.o += 4;
    return this.view.getUint32(this.o - 4, true);
  }

  private name(wide: boolean): string {
    const n = wide ? this.u32() : this.u16();
    if (n === 0 || n > 200 || this.o + n > this.d.length) throw new Failure(`name length ${n} at ${this.o.toString(16)}`);
    let s = "";
    for (let i = 0; i < n; i += 1) {
      const c = this.d[this.o + i]!;
      if (c < 0x20 || c > 0x7e) throw new Failure(`non-ascii name at ${this.o.toString(16)}`);
      s += String.fromCharCode(c);
    }
    this.o += n;
    return s;
  }

  private typeRef(): number {
    const start = this.o;
    const v = this.u16();
    if ((v & 0x8000) === 0) {
      if (v < this.counter) return v;
      throw new Failure(`back reference ${v} to an unregistered id at ${start.toString(16)}`);
    }
    const id = v & 0x7fff;
    if (id !== this.counter) throw new Failure(`inline id ${id} differs from counter ${this.counter} at ${start.toString(16)}`);
    this.counter += 1;
    if (this.u16() !== 0) throw new Failure(`inline definition marker at ${(this.o - 2).toString(16)}`);
    this.body(id, this.name(false));
    return id;
  }

  private body(id: number, name: string): void {
    const slot = this.order.length;
    this.order.push(null);
    const baseId = this.typeRef();
    const version = this.u32() | 0;
    const count = this.u32();
    if (count > 400) throw new Failure(`field count ${count} of ${name}`);
    const fields: SchemaField[] = [];
    for (let i = 0; i < count; i += 1) {
      const fieldName = this.name(true);
      fields.push(this.core(fieldName, false));
    }
    const guids: string[] = [];
    if (this.guidLists) {
      const n = this.u32();
      if (n * 16 > this.d.length - this.o) throw new Failure(`GUID count ${n} of ${name}`);
      for (let i = 0; i < n; i += 1, this.o += 16) {
        guids.push(Array.from(this.d.subarray(this.o, this.o + 16), (b) => b.toString(16).padStart(2, "0")).join(""));
      }
    }
    this.order[slot] = { id, name, base: baseId, version, fields, guids };
  }

  private core(name: string, inTemplate: boolean): SchemaField {
    const start = this.o;
    const type = this.u8();
    const mods = this.u8();
    const extra = this.u16();
    let fixed: number | null = null;
    let ref: number | null = null;
    let ref2: number | null = null;
    let args: SchemaField[] | null = null;
    if (mods >> 4 === 1) {
      const n = this.u32();
      if (n === 0 || n > 100000) throw new Failure(`fixed count ${n}`);
      fixed = n;
    }
    if (type === 0x0e) {
      if ((mods & 0x0f) === 0) {
        ref = this.typeRef();
        if (inTemplate) ref2 = this.typeRef();
      }
    } else if (type === 0x0d) {
      const n = this.u32();
      if (n > 8) throw new Failure(`template argument count ${n}`);
      args = [];
      for (let i = 0; i < n; i += 1) {
        if (this.u8() !== 0x20) throw new Failure(`template argument tag at ${(this.o - 1).toString(16)}`);
        args.push(this.core("", true));
      }
    } else if (type === 0 || type > 0x0f) {
      throw new Failure(`unknown type code ${type.toString(16)} at ${start.toString(16)}`);
    }
    return schemaField(name, type, mods, extra, fixed, ref, ref2, args);
  }

  run(): SchemaClass[] {
    while (this.o < this.d.length) {
      let rest = false;
      for (let i = this.o; i < this.d.length; i += 1) {
        if (this.d[i] !== 0) {
          rest = true;
          break;
        }
      }
      if (!rest) break;
      if (this.u16() !== 0) throw new Failure(`definition marker at ${(this.o - 2).toString(16)}`);
      const name = this.name(false);
      this.body(this.counter++, name);
    }
    return (this.order as SchemaClass[]).slice().sort((a, b) => a.id - b.id);
  }
}

/** RvtIO's `TfSchemaReader.TryParse`: the GUID-list layout only; null unless it parses and defines a class. */
export function tryParseTfSchema(data: Uint8Array): SchemaDocument | null {
  try {
    const classes = new Reader(data, true).run();
    if (classes.length === 0) return null;
    const document = new SchemaDocument();
    document.classes = classes;
    return document;
  } catch (error) {
    if (error instanceof Failure) return null;
    throw error;
  }
}

/** RvtIO's `TfSchemaReader.Read`: the schema of an open file, or null. */
export function readTfSchema(root: RvtRoot): SchemaDocument | null {
  if (!schemas.has(root)) {
    const stream = readPagedGzipStream(root, "Formats", "Latest");
    schemas.set(root, stream ? tryParseTfSchema(stream) : null);
  }
  return schemas.get(root)!;
}

/** Each file's schema is parsed once; a `SchemaDocument` is not changed by its readers. */
const schemas = new WeakMap<RvtRoot, SchemaDocument | null>();

/** RvtIO's `FormatsSchema`: the stored fields of each class, by id and by name. */
export type FormatsField = { name: string; type: number; mods: number; ref: number | null; count: number | null };
export type FormatsClassDef = { id: number; name: string; base: number; version: number; fields: FormatsField[] };

export class FormatsSchema {
  readonly classes = new Map<number, FormatsClassDef>();
  private readonly byName = new Map<string, number>();
  release: number | null = null;

  constructor(document: SchemaDocument) {
    for (const c of document.classes) {
      const def: FormatsClassDef = {
        id: c.id,
        name: c.name,
        base: c.base,
        version: c.version >>> 0,
        fields: c.fields.filter((f) => f.stored).map((f) => ({ name: f.name, type: f.type, mods: f.mods, ref: f.ref, count: f.fixed })),
      };
      this.classes.set(c.id, def);
      if (!this.byName.has(c.name)) this.byName.set(c.name, c.id);
    }
  }

  idOf(name: string): number | null {
    return this.byName.get(name) ?? null;
  }

  get(name: string): FormatsClassDef | null {
    const id = this.idOf(name);
    return id === null ? null : this.classes.get(id)!;
  }
}

const BY_MARKER = new Map([
  [779, 2020], [801, 2021], [817, 2022], [869, 2023], [891, 2024], [913, 2025], [931, 2026], [951, 2027],
]);
const BY_CLASS_COUNT = new Map([
  [4098, 2019], [4164, 2020], [4168, 2021], [4307, 2022], [4418, 2023], [4492, 2024], [4600, 2025], [4690, 2026], [4757, 2027],
]);

/** RvtIO's `SchemaRelease`. */
export const SchemaRelease = {
  fromEvidence(markerId: number | null, classCount: number): number | null {
    const marker = markerId !== null ? BY_MARKER.get(markerId) ?? null : null;
    const count = BY_CLASS_COUNT.get(classCount) ?? null;
    if (marker !== null && count !== null && marker !== count) return null;
    return marker ?? count;
  },
  fromSchema(schema: FormatsSchema): number | null {
    return SchemaRelease.fromEvidence(schema.idOf("ContentMarker"), schema.classes.size);
  },
  saved(revitVersion: string | null | undefined): number | null {
    if (revitVersion === undefined || revitVersion === null || !/^\s*[+-]?\d+\s*$/.test(revitVersion)) return null;
    const year = Number(revitVersion);
    return year >= 2000 && year <= 2100 ? year : null;
  },
  effective(saved: number | null, schema: number | null): number | null {
    return schema ?? saved;
  },
  idWidth(release: number | null): 4 | 8 | null {
    return release === null ? null : release >= 2024 ? 8 : 4;
  },
  rowLength(release: number | null): number | null {
    const width = SchemaRelease.idWidth(release);
    return width === null ? null : width === 8 ? 40 : 28;
  },
};
