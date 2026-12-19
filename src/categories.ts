import { protectedRoutes } from "./auth";
import { categoryColumns, categoryJson, key, list, mysqlId, one, required, type Category } from "./db";
import { endpoint, field, meta, now, pagination, readBody, success, type RequestContext } from "./http";

type CategoryBody = { name: string; type: string; icon: string; color: string };

function readCategory(c: RequestContext) {
  return readBody<CategoryBody>(c, "CategoryRequest", [
    field("name", "Name", "string", "required"), field("type", "Type", "string", "required", "oneof=income expense"),
    field("icon", "Icon"), field("color", "Color"),
  ]);
}

const notFound = [404, "Category not found"] as const;
export const categories = protectedRoutes();

categories.get("/", endpoint("Failed to fetch categories", async (c) => {
  const { page, limit, offset } = pagination(c);
  const total = await one<{ total: number }>(c.env.DB, "SELECT COUNT(*) AS total FROM categories WHERE created_by = ? AND deleted_at IS NULL", c.get("userId"));
  const rows = await list<Category>(c.env.DB, `
    SELECT ${categoryColumns} FROM categories WHERE created_by = ? AND deleted_at IS NULL
    ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?
  `, c.get("userId"), limit, offset);
  return success(c, "Categories fetched successfully", rows.map(categoryJson), 200, meta(page, limit, total?.total ?? 0));
}));

categories.post("/", endpoint("Failed to create category", async (c) => {
  const body = await readCategory(c);
  const time = now();
  const row = await required<Category>(c.env.DB, `
    INSERT INTO categories (name, name_key, type, icon, color, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${categoryColumns}
  `, body.name, key(body.name), body.type, body.icon, body.color, c.get("userId"), time, time);
  return success(c, "Category created successfully", categoryJson(row), 201);
}));

categories.get("/:id", endpoint("Category not found", async (c) => {
  const row = await required<Category>(c.env.DB, `
    SELECT ${categoryColumns} FROM categories WHERE id = ? AND created_by = ? AND deleted_at IS NULL
  `, mysqlId(c.req.param("id")), c.get("userId"));
  return success(c, "Category detail fetched successfully", categoryJson(row));
}, notFound));

categories.put("/:id", endpoint("Failed to update category", async (c) => {
  const body = await readCategory(c);
  const row = await required<Category>(c.env.DB, `
    UPDATE categories SET name = ?, name_key = ?, type = ?, icon = ?, color = ?, updated_at = ?
    WHERE id = ? AND created_by = ? AND deleted_at IS NULL RETURNING ${categoryColumns}
  `, body.name, key(body.name), body.type, body.icon, body.color, now(), mysqlId(c.req.param("id")), c.get("userId"));
  return success(c, "Category updated successfully", categoryJson(row));
}, notFound));

categories.delete("/:id", endpoint("Failed to delete category", async (c) => {
  await required(c.env.DB, `
    UPDATE categories SET deleted_at = ?
    WHERE id = ? AND created_by = ? AND deleted_at IS NULL RETURNING id
  `, now(), mysqlId(c.req.param("id")), c.get("userId"));
  return success(c, "Category deleted successfully");
}, notFound));
