import crypto from "node:crypto";
import type { FolderRecord, TagDimension, TagRecord } from "../../../shared/types.js";
import type { AppDatabase } from "../../db/database.js";
import { AppError } from "../../http/errors.js";
import { rebuildActiveAssetSearchDocuments } from "../search/service.js";
import { recordActivity } from "../system/activity.js";

interface FolderRow {
  id: string;
  parent_id: string | null;
  name: string;
  position: number;
  asset_count: number;
  created_at: string;
  updated_at: string;
}

interface TagRow {
  id: string;
  dimension: TagDimension;
  parent_id: string | null;
  name: string;
  is_system: number;
  asset_count: number;
  created_at: string;
  updated_at: string;
}

function isUniqueError(err: unknown): boolean {
  return err instanceof Error && err.message.toUpperCase().includes("UNIQUE");
}

export function getFolderSubtreeIds(db: AppDatabase, folderId: string): string[] {
  const rows = db.raw
    .prepare(
      `WITH RECURSIVE subtree(id) AS (
         SELECT id FROM folders WHERE id = ?
         UNION
         SELECT f.id FROM folders f JOIN subtree s ON f.parent_id = s.id
       )
       SELECT id FROM subtree`
    )
    .all(folderId) as Array<{ id: string }>;
  return rows.map((row) => row.id);
}

function getActiveFolderAssetIds(db: AppDatabase, folderIds: readonly string[]): string[] {
  const rows = db.raw
    .prepare(
      // Drive the query by folder ID so small subtrees use indexed asset lookups.
      `SELECT a.id
       FROM (SELECT DISTINCT value FROM json_each(?)) AS folder_ids
       CROSS JOIN assets a ON a.folder_id = folder_ids.value
       WHERE a.deleted_at IS NULL`
    )
    .all(JSON.stringify(folderIds)) as Array<{ id: string }>;
  return rows.map((row) => row.id);
}

const folderSelectSql = `
  SELECT f.id, f.parent_id, f.name, f.position, f.created_at, f.updated_at,
         (SELECT COUNT(*) FROM assets a WHERE a.folder_id = f.id AND a.deleted_at IS NULL) AS asset_count
  FROM folders f`;

function toFolderRecord(row: FolderRow): FolderRecord {
  return {
    id: row.id,
    parentId: row.parent_id,
    name: row.name,
    position: row.position,
    assetCount: Number(row.asset_count ?? 0),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export function listFolders(db: AppDatabase): FolderRecord[] {
  const rows = db.raw
    .prepare(`${folderSelectSql}
       ORDER BY f.position ASC, f.name ASC, f.id ASC`)
    .all() as unknown as FolderRow[];

  return rows.map(toFolderRecord);
}

export function createFolder(
  db: AppDatabase,
  actorUserId: string,
  input: { name: string; parentId?: string | null; position?: number }
): FolderRecord {
  const name = input.name.trim();
  if (!name) {
    throw new AppError(400, "VALIDATION_ERROR", "目录名称不能为空");
  }
  const parentId = input.parentId ?? null;
  const id = crypto.randomUUID();
  const now = new Date().toISOString();

  try {
    db.transaction(() => {
      if (parentId) {
        const parent = db.raw.prepare("SELECT id FROM folders WHERE id = ?").get(parentId);
        if (!parent) {
          throw new AppError(404, "NOT_FOUND", "上级目录不存在");
        }
      }

      db.raw
        .prepare(
          `INSERT INTO folders (id, parent_id, name, position, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(id, parentId, name, input.position ?? 0, now, now);

      recordActivity(db, {
        actorUserId,
        action: "folder.create",
        objectType: "folder",
        objectId: id,
        details: { name, parentId }
      });
    });
  } catch (err) {
    if (isUniqueError(err)) {
      throw new AppError(409, "CONFLICT", `同级目录 "${name}" 已存在`);
    }
    throw err;
  }

  return {
    id,
    parentId,
    name,
    position: input.position ?? 0,
    assetCount: 0,
    createdAt: now,
    updatedAt: now
  };
}

export function updateFolder(
  db: AppDatabase,
  actorUserId: string,
  folderId: string,
  input: { name?: string; parentId?: string | null; position?: number }
): FolderRecord {
  const now = new Date().toISOString();
  try {
    return db.transaction(() => {
      const existing = db.raw
        .prepare("SELECT id, parent_id, name, position FROM folders WHERE id = ?")
        .get(folderId) as
        | { id: string; parent_id: string | null; name: string; position: number }
        | undefined;

      if (!existing) {
        throw new AppError(404, "NOT_FOUND", "目录不存在");
      }

      const nextParentId = input.parentId !== undefined ? input.parentId : existing.parent_id;
      if (nextParentId === folderId) {
        throw new AppError(400, "VALIDATION_ERROR", "目录不能设置为自己的上级目录");
      }

      // Check parent existence and circular ancestry
      if (nextParentId) {
        const visited = new Set<string>();
        let cursor: string | null = nextParentId;
        while (cursor) {
          if (cursor === folderId) {
            throw new AppError(400, "VALIDATION_ERROR", "目录层级不能形成循环嵌套");
          }
          if (visited.has(cursor)) {
            throw new AppError(400, "VALIDATION_ERROR", "目标上级目录层级存在循环异常");
          }
          visited.add(cursor);
          const parentRow = db.raw
            .prepare("SELECT parent_id FROM folders WHERE id = ?")
            .get(cursor) as { parent_id: string | null } | undefined;
          if (!parentRow) {
            throw new AppError(404, "NOT_FOUND", "指定的上级目录不存在");
          }
          cursor = parentRow.parent_id;
        }
      }

      const nextName = input.name !== undefined ? input.name.trim() : existing.name;
      if (input.name !== undefined && !nextName) {
        throw new AppError(400, "VALIDATION_ERROR", "目录名称不能为空");
      }

      db.raw
        .prepare(
          `UPDATE folders
           SET name = ?, parent_id = ?, position = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          nextName,
          nextParentId,
          input.position !== undefined ? input.position : existing.position,
          now,
          folderId
        );

      const searchPathChanged = nextName !== existing.name || nextParentId !== existing.parent_id;
      if (searchPathChanged) {
        const subtreeIds = getFolderSubtreeIds(db, folderId);
        rebuildActiveAssetSearchDocuments(db, getActiveFolderAssetIds(db, subtreeIds));
      }

      recordActivity(db, {
        actorUserId,
        action: "folder.update",
        objectType: "folder",
        objectId: folderId,
        details: { name: input.name !== undefined ? nextName : undefined, parentId: nextParentId }
      });

      const row = db.raw
        .prepare(`${folderSelectSql} WHERE f.id = ?`)
        .get(folderId) as unknown as FolderRow;
      return toFolderRecord(row);
    });
  } catch (err) {
    if (isUniqueError(err)) {
      throw new AppError(409, "CONFLICT", "目标层级下已存在同名目录");
    }
    throw err;
  }
}

export function deleteFolder(
  db: AppDatabase,
  actorUserId: string,
  folderId: string,
  options: { recursive?: boolean } = {}
): { deleted: boolean; id: string; deletedIds: string[] } {
  const deletedIds = db.transaction(() => {
    const existing = db.raw
      .prepare("SELECT id, name FROM folders WHERE id = ?")
      .get(folderId) as { id: string; name: string } | undefined;

    if (!existing) {
      throw new AppError(404, "NOT_FOUND", "目录不存在");
    }

    const subtreeRows = db.raw
      .prepare(
        `WITH RECURSIVE subtree(id, depth) AS (
           SELECT id, 0 FROM folders WHERE id = ?
           UNION ALL
           SELECT f.id, s.depth + 1 FROM folders f JOIN subtree s ON f.parent_id = s.id
         )
         SELECT id, depth FROM subtree ORDER BY depth DESC`
      )
      .all(folderId) as Array<{ id: string; depth: number }>;

    if (subtreeRows.length > 1 && !options.recursive) {
      throw new AppError(409, "CONFLICT", "该目录下仍存在子目录，请先移除或删除子目录");
    }

    const ids = subtreeRows.map((row) => row.id);
    const affectedAssetIds = getActiveFolderAssetIds(db, ids);
    const deleteStmt = db.raw.prepare("DELETE FROM folders WHERE id = ?");
    for (const row of subtreeRows) {
      deleteStmt.run(row.id);
    }
    rebuildActiveAssetSearchDocuments(db, affectedAssetIds);
    recordActivity(db, {
      actorUserId,
      action: "folder.delete",
      objectType: "folder",
      objectId: folderId,
      details: {
        name: existing.name,
        recursive: Boolean(options.recursive),
        deletedCount: ids.length
      }
    });
    return ids;
  });

  return { deleted: true, id: folderId, deletedIds };
}

const tagSelectSql = `
  SELECT t.id, t.dimension, t.parent_id, t.name, t.is_system, t.created_at, t.updated_at,
         (SELECT COUNT(*)
          FROM asset_tags at
          JOIN assets a ON a.id = at.asset_id
          WHERE at.tag_id = t.id AND a.deleted_at IS NULL) AS asset_count
  FROM tags t`;

function toTagRecord(row: TagRow): TagRecord {
  return {
    id: row.id,
    dimension: row.dimension,
    parentId: row.parent_id,
    name: row.name,
    isSystem: row.is_system === 1,
    assetCount: Number(row.asset_count ?? 0),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export function listTags(db: AppDatabase, dimension?: TagDimension): TagRecord[] {
  const whereSql = dimension ? "WHERE t.dimension = ?" : "";
  const params = dimension ? [dimension] : [];
  const rows = db.raw
    .prepare(`${tagSelectSql}
       ${whereSql}
       ORDER BY t.dimension ASC, t.is_system DESC, t.name ASC, t.id ASC`)
    .all(...params) as unknown as TagRow[];

  return rows.map(toTagRecord);
}

export function createTag(
  db: AppDatabase,
  actorUserId: string,
  input: { dimension: TagDimension; name: string; parentId?: string | null }
): TagRecord {
  const name = input.name.trim();
  if (!name) {
    throw new AppError(400, "VALIDATION_ERROR", "标签名称不能为空");
  }
  const parentId = input.parentId ?? null;
  const id = crypto.randomUUID();
  const now = new Date().toISOString();

  try {
    db.transaction(() => {
      if (parentId) {
        const parent = db.raw
          .prepare("SELECT id, dimension FROM tags WHERE id = ?")
          .get(parentId) as { id: string; dimension: TagDimension } | undefined;
        if (!parent) {
          throw new AppError(404, "NOT_FOUND", "上级标签不存在");
        }
        if (parent.dimension !== input.dimension) {
          throw new AppError(400, "VALIDATION_ERROR", "子标签维度必须与上级标签一致");
        }
      }

      db.raw
        .prepare(
          `INSERT INTO tags (id, dimension, parent_id, name, is_system, created_at, updated_at)
           VALUES (?, ?, ?, ?, 0, ?, ?)`
        )
        .run(id, input.dimension, parentId, name, now, now);

      recordActivity(db, {
        actorUserId,
        action: "tag.create",
        objectType: "tag",
        objectId: id,
        details: { dimension: input.dimension, name, parentId }
      });
    });
  } catch (err) {
    if (isUniqueError(err)) {
      throw new AppError(409, "CONFLICT", `标签 "${name}" 在当前维度下已存在`);
    }
    throw err;
  }

  return {
    id,
    dimension: input.dimension,
    parentId,
    name,
    isSystem: false,
    assetCount: 0,
    createdAt: now,
    updatedAt: now
  };
}

function getActiveTagAssetIds(db: AppDatabase, tagId: string): string[] {
  const rows = db.raw
    .prepare(
      `SELECT at.asset_id
       FROM asset_tags at
       JOIN assets a ON a.id = at.asset_id
       WHERE at.tag_id = ? AND a.deleted_at IS NULL`
    )
    .all(tagId) as Array<{ asset_id: string }>;
  return rows.map((row) => row.asset_id);
}

export function updateTag(
  db: AppDatabase,
  actorUserId: string,
  tagId: string,
  input: { name?: string; parentId?: string | null }
): TagRecord {
  const now = new Date().toISOString();
  try {
    return db.transaction(() => {
      const existing = db.raw
        .prepare("SELECT id, dimension, parent_id, name FROM tags WHERE id = ?")
        .get(tagId) as
        | { id: string; dimension: TagDimension; parent_id: string | null; name: string }
        | undefined;

      if (!existing) {
        throw new AppError(404, "NOT_FOUND", "标签不存在");
      }

      const nextParentId = input.parentId !== undefined ? input.parentId : existing.parent_id;
      if (nextParentId === tagId) {
        throw new AppError(400, "VALIDATION_ERROR", "标签不能设置为自身上级");
      }

      // Check parent existence, dimension consistency, and circular ancestry
      if (nextParentId) {
        const visited = new Set<string>();
        let cursor: string | null = nextParentId;
        while (cursor) {
          if (cursor === tagId) {
            throw new AppError(400, "VALIDATION_ERROR", "标签层级不能形成循环嵌套");
          }
          if (visited.has(cursor)) {
            throw new AppError(400, "VALIDATION_ERROR", "目标上级标签层级存在循环异常");
          }
          visited.add(cursor);
          const parentRow = db.raw
            .prepare("SELECT dimension, parent_id FROM tags WHERE id = ?")
            .get(cursor) as { dimension: TagDimension; parent_id: string | null } | undefined;
          if (!parentRow) {
            throw new AppError(404, "NOT_FOUND", "指定的上级标签不存在");
          }
          if (parentRow.dimension !== existing.dimension) {
            throw new AppError(400, "VALIDATION_ERROR", "子标签维度必须与上级标签一致");
          }
          cursor = parentRow.parent_id;
        }
      }

      const nextName = input.name !== undefined ? input.name.trim() : existing.name;
      if (input.name !== undefined && !nextName) {
        throw new AppError(400, "VALIDATION_ERROR", "标签名称不能为空");
      }

      db.raw
        .prepare("UPDATE tags SET name = ?, parent_id = ?, updated_at = ? WHERE id = ?")
        .run(nextName, nextParentId, now, tagId);

      if (nextName !== existing.name) {
        rebuildActiveAssetSearchDocuments(db, getActiveTagAssetIds(db, tagId));
      }

      recordActivity(db, {
        actorUserId,
        action: "tag.update",
        objectType: "tag",
        objectId: tagId,
        details: { name: input.name !== undefined ? nextName : undefined, parentId: nextParentId }
      });

      const row = db.raw
        .prepare(`${tagSelectSql} WHERE t.id = ?`)
        .get(tagId) as unknown as TagRow;
      return toTagRecord(row);
    });
  } catch (err) {
    if (isUniqueError(err)) {
      throw new AppError(409, "CONFLICT", "当前维度下已存在同名标签");
    }
    throw err;
  }
}

export function deleteTag(
  db: AppDatabase,
  actorUserId: string,
  tagId: string
): { deleted: boolean; id: string } {
  db.transaction(() => {
    const existing = db.raw
      .prepare("SELECT id, name, dimension FROM tags WHERE id = ?")
      .get(tagId) as { id: string; name: string; dimension: string } | undefined;

    if (!existing) {
      throw new AppError(404, "NOT_FOUND", "标签不存在");
    }

    const childCount = (
      db.raw.prepare("SELECT COUNT(*) AS count FROM tags WHERE parent_id = ?").get(tagId) as {
        count: number;
      }
    ).count;

    if (childCount > 0) {
      throw new AppError(409, "CONFLICT", "该标签下存在子标签，请先移除子标签");
    }

    const linkedAssetIds = getActiveTagAssetIds(db, tagId);
    db.raw.prepare("DELETE FROM tags WHERE id = ?").run(tagId);
    rebuildActiveAssetSearchDocuments(db, linkedAssetIds);
    recordActivity(db, {
      actorUserId,
      action: "tag.delete",
      objectType: "tag",
      objectId: tagId,
      details: { name: existing.name, dimension: existing.dimension }
    });
  });

  return { deleted: true, id: tagId };
}
