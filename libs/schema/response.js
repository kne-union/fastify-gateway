'use strict';

/**
 * OpenAPI 响应 schema helper（遵循《Fastify 业务插件开发指南》4.2）。
 *
 * 背景：response schema 会被 fast-json-stringify 实际用于序列化响应——未声明字段会被丢弃，
 * 非 nullable 的 null 会被强转，type 数组遇到不匹配类型会直接 500。本项目是给已有接口补文档，
 * 必须「补文档不改变行为」（4.3），因此统一用本 helper：
 *   - 标量：nullable: true + description，不用 type 数组；
 *   - ID / 外键 / 日期 / JSON 列 / 类型不确定字段：只写 description，不写 type（原样输出）；
 *   - 对象：nullable: true + additionalProperties: true，避免序列化改变实际输出。
 */
const str = (description) => ({ type: 'string', nullable: true, description });
const num = (description) => ({ type: 'number', nullable: true, description });
const bool = (description) => ({ type: 'boolean', nullable: true, description });
// ID / 日期 / JSON 列：不声明 type，原样输出
const any = (description) => ({ description });
const obj = (description, properties) => ({
  type: 'object',
  nullable: true,
  additionalProperties: true,
  description,
  properties
});
// 数组同样 nullable：DB 中 JSON 列可能为 null，非 nullable 会被 fast-json-stringify 强转成 []
const arr = (description, items) => ({ type: 'array', nullable: true, description, items });

// 200 响应统一包装：{ 200: <schema with description> }
const success = (description, schema) => ({
  200: Object.assign({}, schema || { type: 'object' }, { description })
});
// 空对象响应
const empty = (description) => success(description || '操作成功，返回空对象');

module.exports = { str, num, bool, any, obj, arr, success, empty };
