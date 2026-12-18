// 分类目录匹配：把需求里的“类目”（如 线性稳压器(LDO)）映射到立创商城分类。
import { cleanText } from './url.js';

export function normalizeCategoryName(name) {
  return cleanText(name)
    .toLowerCase()
    .replace(/[\s（）()]/g, '')
    .replace(/[，,]/g, '');
}

/** 在目录里找一个最匹配的分类：精确 → 包含（取名字最短的）。 */
export function findCategory(categories, wanted) {
  const want = normalizeCategoryName(wanted);
  if (!want) return null;
  const list = Array.isArray(categories) ? categories : [];
  const exact = list.find((c) => normalizeCategoryName(c.name) === want);
  if (exact) return exact;
  const partial = list.filter((c) => {
    const n = normalizeCategoryName(c.name);
    return n.includes(want) || want.includes(n);
  });
  if (!partial.length) return null;
  partial.sort((a, b) => a.name.length - b.name.length || (b.count || 0) - (a.count || 0));
  return partial[0];
}

export function filterCategories(categories, keyword) {
  const want = normalizeCategoryName(keyword);
  const list = Array.isArray(categories) ? categories : [];
  if (!want) return list;
  return list.filter((c) => normalizeCategoryName(c.name).includes(want));
}
