/* ============================================================
 * 核心状态与元素
 * ============================================================ */
const cardsContainer = document.getElementById("cardsContainer");
const statusText = document.getElementById("statusText");
const urlInput = document.getElementById("urlInput");
const saveBtn = document.getElementById("saveBtn");
const paginationBar = document.getElementById("paginationBar");
const searchInput = document.getElementById("searchKeyword");

const ORACLE_DOMAIN = "https://oracle.mcck.ccwu.cc";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 全局应用状态
const AppState = {
  scope: "home", // home | fav | archive | category
  category: "",
  keyword: "",
  page: 1,
  pageSize: (() => {
    const savedPageSize = Number(localStorage.getItem("linkmind_pageSize"));

    if ([10, 20, 30, 40, 50].includes(savedPageSize)) {
      return savedPageSize;
    }

    return 20;
  })(),
  selectedIds: new Set(),
  isSelectAll: false,
  listData: [],
};

const BookmarkCache = (() => {
  // 所有书签的共享数据记录
  const records = new Map();

  // 分页缓存
  const pages = new Map();

  // ============================================================
  // localStorage 持久化缓存
  // ============================================================

  // 本地缓存存储键
  const STORAGE_KEY = "linkmind_bookmark_cache";

  // 本地缓存结构版本
  // 将来调整存储结构时，可以通过这个版本判断是否需要重建
  const STORAGE_SCHEMA_VERSION = 1;

  // 本地缓存对应的后端数据版本
  // null 表示尚未完成后端版本校验
  let persistedDataVersion = null;

  // ============================================================
  // 分类路径变更版本管理
  // 用于防止旧 /api/list 响应覆盖分类移动或重命名后的路径
  // ============================================================

  // 当前分类路径变更版本
  let categoryPathVersion = 0;

  // 记录每次分类路径变化
  // 旧请求返回时，根据请求发出时的版本，补上之后发生的路径变化
  const categoryPathChanges = [];

  // ============================================================
  // 正在执行的 /api/list 请求登记
  // ============================================================

  // 请求 ID 递增计数器
  let nextCategoryPathRequestId = 0;

  // 正在执行的请求
  // key：请求 ID
  // value：请求开始时的分类路径版本
  const activeCategoryPathRequests = new Map();

  // ============================================================
  // 书签共享记录并发保护
  // ============================================================

  // 列表请求 ID 递增计数器
  let nextListRequestId = 0;

  // 本地书签修改版本
  let localMutationVersion = 0;

  // 正在执行的列表请求
  // key：请求 ID
  // value：请求开始时的版本信息
  const activeListRequests = new Map();

  // 每条书签的版本信息
  // key：书签 ID
  // value：{ serverRequestId, localMutationVersion }
  const recordVersions = new Map();

  // 已删除书签保护标记
  // key：书签 ID
  // value：删除时的本地修改版本
  const deletedRecords = new Map();

  // 缓存代数
  // clear() 时递增，阻止清空前的旧请求重新写入
  let cacheEpoch = 0;

  // ---------- 基础辅助方法 ----------

  // 判断某个分类路径是否属于指定分类树
  function isInsideTree(path, rootPath) {
    return path === rootPath || path.startsWith(rootPath + "/");
  }

  // ============================================================
  // 获取当前分类路径版本
  // ============================================================

  function getCategoryPathVersion() {
    return categoryPathVersion;
  }

  // ============================================================
  // 登记一个分类路径请求
  // ============================================================

  function beginCategoryPathRequest() {
    const requestId = ++nextCategoryPathRequestId;

    // 记录请求开始时的版本
    const requestVersion = categoryPathVersion;

    activeCategoryPathRequests.set(requestId, requestVersion);

    return {
      id: requestId,
      version: requestVersion,
    };
  }

  // ============================================================
  // 请求结束后释放登记
  // ============================================================

  function endCategoryPathRequest(requestToken) {
    if (!requestToken) return;

    // 只有确实登记过的请求，才执行释放
    if (!activeCategoryPathRequests.has(requestToken.id)) {
      return;
    }

    activeCategoryPathRequests.delete(requestToken.id);

    // 清理不再需要的历史记录
    pruneCategoryPathChanges();
  }

  // ============================================================
  // 安全清理不再需要的分类路径变更记录
  // ============================================================

  function pruneCategoryPathChanges() {
    // 没有正在执行的列表请求
    // 所有历史记录都已经没有用途
    if (activeCategoryPathRequests.size === 0) {
      categoryPathChanges.length = 0;

      return;
    }

    // 找出所有正在执行请求中最旧的版本
    let oldestRequestVersion = Infinity;

    for (const version of activeCategoryPathRequests.values()) {
      if (version < oldestRequestVersion) {
        oldestRequestVersion = version;
      }
    }

    // 删除最旧请求也不再需要的历史记录
    //
    // 请求版本为 V 的请求，只需要 version > V 的变化记录
    // 因此 version <= 最旧请求版本的记录可以安全删除
    while (categoryPathChanges.length > 0 && categoryPathChanges[0].version <= oldestRequestVersion) {
      categoryPathChanges.shift();
    }
  }

  // ============================================================
  // 登记一个列表请求
  // ============================================================

  function beginListRequest() {
    const requestId = ++nextListRequestId;

    const token = {
      id: requestId,

      // 请求开始时的本地修改版本
      localMutationVersion,

      // 请求开始时的缓存代数
      epoch: cacheEpoch,
    };

    activeListRequests.set(requestId, token);

    return token;
  }

  // ============================================================
  // 请求结束后释放登记
  // ============================================================

  function endListRequest(requestToken) {
    if (!requestToken) return;

    if (!activeListRequests.has(requestToken.id)) {
      return;
    }

    activeListRequests.delete(requestToken.id);

    // 清理已经不再需要的删除保护标记
    pruneDeletedRecords();
  }

  // ============================================================
  // 清理不再需要的删除保护标记
  // ============================================================

  function pruneDeletedRecords() {
    for (const [deletedId, deletedVersion] of deletedRecords) {
      let hasOlderRequest = false;

      // 检查是否还有删除之前发出的请求没有结束
      for (const request of activeListRequests.values()) {
        if (request.localMutationVersion < deletedVersion) {
          hasOlderRequest = true;
          break;
        }
      }

      // 没有旧请求需要保护时，删除标记可以清理
      if (!hasOlderRequest) {
        deletedRecords.delete(deletedId);
      }
    }
  }

  // ============================================================
  // 登记单条书签的本地修改
  // ============================================================

  function markLocalBookmarkMutation(id) {
    const key = String(id);

    localMutationVersion++;

    const meta = recordVersions.get(key) || {
      serverRequestId: 0,
      localMutationVersion: 0,
    };

    meta.localMutationVersion = localMutationVersion;

    recordVersions.set(key, meta);

    return localMutationVersion;
  }

  // ============================================================
  // 登记单条书签删除
  // ============================================================

  function markBookmarkDeleted(id) {
    const key = String(id);

    localMutationVersion++;

    deletedRecords.set(key, localMutationVersion);

    records.delete(key);

    recordVersions.delete(key);

    // 如果没有删除之前发出的旧请求，
    // 立即清理不再需要的删除保护标记
    pruneDeletedRecords();
  }

  // ============================================================
  // 修正旧请求返回的书签分类路径
  // ============================================================

  function rebaseCategoryPaths(items, requestVersion) {
    if (!Array.isArray(items) || items.length === 0) {
      return items || [];
    }

    // 请求发出后，分类路径没有发生变化
    if (requestVersion === categoryPathVersion) {
      return items;
    }

    // 找出请求发出之后发生的所有分类路径变化
    const changes = categoryPathChanges.filter((change) => change.version > requestVersion);

    if (changes.length === 0) {
      return items;
    }

    // 逐条修正书签路径
    for (const item of items) {
      let currentPath = item.category_path || "";

      if (!currentPath) continue;

      // 按照发生顺序依次应用路径变更
      for (const change of changes) {
        if (!isInsideTree(currentPath, change.oldPath)) {
          continue;
        }

        currentPath = change.newPath + currentPath.slice(change.oldPath.length);
      }

      item.category_path = currentPath;
    }

    return items;
  }

  // ============================================================
  // 判断分类请求期间，请求对应的分类路径是否发生过变化
  // ============================================================

  function hasCategoryPathChangedSince(path, requestVersion) {
    if (!path) return false;

    // 检查请求发出后发生的路径变化
    return categoryPathChanges.some((change) => {
      return change.version > requestVersion && isInsideTree(path, change.oldPath);
    });
  }

  // 生成分页缓存键
  function makePageKey(state) {
    return JSON.stringify([state.scope, state.category || "", state.keyword || "", Number(state.page) || 1, Number(state.pageSize) || 20]);
  }

  // ============================================================
  // 将内存缓存保存到 localStorage
  // ============================================================

  function persistCache() {
    try {
      // 只保存有效分页缓存
      const validPages = [];

      for (const [key, entry] of pages) {
        if (!entry || entry.dirty) {
          continue;
        }

        validPages.push([key, entry]);
      }

      // 保存当前共享书签记录和分页缓存
      const cacheData = {
        schemaVersion: STORAGE_SCHEMA_VERSION,

        // 后端数据版本
        dataVersion: persistedDataVersion,

        // 共享书签记录
        records: Array.from(records.entries()),

        // 分页缓存
        pages: validPages,

        // 保存时间
        savedAt: Date.now(),
      };

      localStorage.setItem(STORAGE_KEY, JSON.stringify(cacheData));

      return true;
    } catch (error) {
      console.warn("[BookmarkCache] 本地缓存保存失败：", error);

      return false;
    }
  }

  // ============================================================
  // 从 localStorage 恢复内存缓存
  // ============================================================

  function restoreCache() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);

      if (!raw) {
        return false;
      }

      const cacheData = JSON.parse(raw);

      // 检查缓存结构版本
      if (!cacheData || cacheData.schemaVersion !== STORAGE_SCHEMA_VERSION || !Array.isArray(cacheData.records) || !Array.isArray(cacheData.pages)) {
        localStorage.removeItem(STORAGE_KEY);

        return false;
      }

      // 恢复后端数据版本
      persistedDataVersion = Number.isInteger(cacheData.dataVersion) ? cacheData.dataVersion : null;

      // =====================================================
      // 1. 恢复共享书签记录
      // =====================================================

      records.clear();

      for (const pair of cacheData.records) {
        if (!Array.isArray(pair) || pair.length !== 2 || !pair[1] || pair[1].id === undefined || pair[1].id === null) {
          continue;
        }

        records.set(String(pair[0]), pair[1]);
      }

      // =====================================================
      // 2. 恢复分页缓存
      // =====================================================

      pages.clear();

      for (const pair of cacheData.pages) {
        if (!Array.isArray(pair) || pair.length !== 2) {
          continue;
        }

        const [key, entry] = pair;

        if (!entry || !Array.isArray(entry.ids) || entry.dirty) {
          continue;
        }

        // =====================================================
        // 检查分页缓存结构是否完整
        // =====================================================

        if (typeof key !== "string" || typeof entry.scope !== "string" || !Number.isInteger(Number(entry.page)) || Number(entry.page) < 1 || !Number.isInteger(Number(entry.pageSize)) || Number(entry.pageSize) < 1 || !Number.isFinite(Number(entry.total)) || !Number.isFinite(Number(entry.totalPages))) {
          continue;
        }

        // 检查分页缓存 key 是否与分页内容一致
        if (key !== makePageKey(entry)) {
          continue;
        }

        // 检查该分页引用的书签是否都存在
        const hasMissingRecord = entry.ids.some((id) => !records.has(String(id)));

        if (hasMissingRecord) {
          continue;
        }

        // 通过检查后恢复分页缓存
        pages.set(key, entry);
      }
      console.log("[BookmarkCache] 本地缓存恢复成功：", records.size, "条书签，", pages.size, "个分页");

      return true;
    } catch (error) {
      console.warn("[BookmarkCache] 本地缓存恢复失败：", error);

      records.clear();
      pages.clear();

      persistedDataVersion = null;

      return false;
    }
  }

  // ============================================================
  // 获取本地缓存对应的后端数据版本
  // ============================================================

  function getPersistedDataVersion() {
    return persistedDataVersion;
  }

  // ============================================================
  // 更新本地缓存对应的后端数据版本
  // ============================================================

  function setPersistedDataVersion(version) {
    const value = Number(version);

    if (!Number.isInteger(value) || value < 0) {
      return false;
    }

    persistedDataVersion = value;

    persistCache();

    return true;
  }

  // ---------- 书签记录管理 ----------

  // ============================================================
  // 将服务器书签数据合并到共享记录
  //
  // requestToken：
  //   传入列表请求令牌时，执行并发保护
  //   不传入时，兼容原有调用方式
  // ============================================================

  function mergeRecords(items, requestToken = null) {
    if (!Array.isArray(items) || items.length === 0) {
      return [];
    }

    // 请求来自缓存清空之前，禁止写入
    if (requestToken && requestToken.epoch !== cacheEpoch) {
      return [];
    }

    const mergedItems = [];

    for (const item of items) {
      if (!item || item.id === null || item.id === undefined) {
        continue;
      }

      const id = String(item.id);

      // 已删除的书签不能重新进入共享记录
      if (deletedRecords.has(id)) {
        continue;
      }

      const existing = records.get(id);

      const meta = recordVersions.get(id) || {
        serverRequestId: 0,
        localMutationVersion: 0,
      };

      // =====================================================
      // 有请求令牌时，执行服务器请求并发保护
      // =====================================================

      if (requestToken) {
        // 有更新的服务器请求已经写入过这条记录
        if (meta.serverRequestId > requestToken.id) {
          if (existing) {
            mergedItems.push(existing);
          }

          continue;
        }

        // 请求发出后，本地已经修改过这条书签
        if (meta.localMutationVersion > requestToken.localMutationVersion) {
          if (existing) {
            mergedItems.push(existing);
          }

          continue;
        }
      }

      // =====================================================
      // 合并记录
      // =====================================================

      let sharedItem;

      if (existing) {
        Object.assign(existing, item);

        sharedItem = existing;
      } else {
        sharedItem = item;

        records.set(id, sharedItem);
      }

      // 记录最近一次服务器请求写入版本
      if (requestToken) {
        meta.serverRequestId = requestToken.id;
      }

      recordVersions.set(id, meta);

      mergedItems.push(sharedItem);
    }

    return mergedItems;
  }

  // ============================================================
  // 本地新增书签合并
  // 用于新增书签成功后插入第一页缓存
  // ============================================================

  function mergeLocalRecords(items) {
    if (!Array.isArray(items) || items.length === 0) {
      return [];
    }

    const mergedItems = [];

    for (const item of items) {
      if (!item || item.id === null || item.id === undefined) {
        continue;
      }

      const id = String(item.id);

      // 删除保护期间不允许重新插入
      if (deletedRecords.has(id)) {
        continue;
      }

      const existing = records.get(id);

      let sharedItem;

      if (existing) {
        Object.assign(existing, item);

        sharedItem = existing;
      } else {
        sharedItem = item;

        records.set(id, sharedItem);
      }

      // 将本地新增视为一次本地修改
      markLocalBookmarkMutation(id);

      mergedItems.push(sharedItem);
    }

    // 同步保存本地新增书签
    persistCache();

    return mergedItems;
  }

  // 登记本地新增书签，并返回共享记录
  function registerLocalBookmark(record) {
    const result = mergeLocalRecords([record]);
    return result[0] || null;
  }

  // 更新某条书签的指定字段
  function updateBookmarkFields(id, fields) {
    const key = String(id);

    let item = records.get(key);

    // 如果缓存记录中没有，尝试从当前列表数据中获取
    if (!item && Array.isArray(AppState.listData)) {
      item = AppState.listData.find((record) => String(record.id) === key);

      if (item) {
        records.set(key, item);
      }
    }

    // 如果仍然没有记录，但传入的是完整记录，则建立共享记录
    if (!item && fields && typeof fields === "object") {
      if (fields.id !== undefined && String(fields.id) === key) {
        item = fields;
        records.set(key, item);
      }
    }

    if (!item) return false;

    // 更新本地修改版本
    markLocalBookmarkMutation(key);

    Object.assign(item, fields);

    // 同步保存书签修改
    persistCache();

    return true;
  }

  // 更新收藏状态
  function updateBookmarkFavorite(id, isFavorite) {
    return updateBookmarkFields(id, {
      is_favorite: Number(isFavorite),
    });
  }

  // 更新归档状态
  function updateBookmarkStatus(id, status) {
    return updateBookmarkFields(id, {
      status,
    });
  }

  // 更新单条书签的分类路径
  function updateBookmarkCategory(id, categoryPath) {
    return updateBookmarkFields(id, {
      category_path: categoryPath,
    });
  }

  // ---------- 分页缓存管理 ----------

  // 保存一个分页
  function savePage(state, items, total, totalPages, requestToken = null) {
    // 请求来自缓存清空之前，禁止写入分页缓存
    if (requestToken && requestToken.epoch !== cacheEpoch) {
      return mergeRecords(items, requestToken);
    }

    // 请求开始后发生过本地修改：
    // 允许合并单条记录，但不允许旧请求覆盖分页缓存
    const hasLocalMutation = requestToken && requestToken.localMutationVersion < localMutationVersion;

    const sharedItems = mergeRecords(items, requestToken);

    // 旧请求不再写入分页缓存
    if (hasLocalMutation) {
      return sharedItems;
    }

    const page = Number(state.page) || 1;
    const pageSize = Number(state.pageSize) || 20;

    const entry = {
      scope: state.scope,
      category: state.category || "",
      keyword: state.keyword || "",
      page,
      pageSize,

      ids: sharedItems.map((item) => String(item.id)),

      total: Number(total) || 0,
      totalPages: Number(totalPages) || 0,

      overflowCount: page === 1 ? Math.max(0, sharedItems.length - pageSize) : 0,

      dirty: false,
    };

    pages.set(makePageKey(entry), entry);

    // 同步保存到 localStorage
    persistCache();

    return sharedItems;
  }

  // 获取一个分页
  function getPage(state) {
    const entry = pages.get(makePageKey(state));

    if (!entry || entry.dirty) return null;

    const items = [];

    for (const id of entry.ids) {
      const item = records.get(id);

      if (!item) {
        entry.dirty = true;
        return null;
      }
      items.push(item);
    }

    return {
      data: items,
      total: entry.total,
      totalPages: entry.totalPages,
      overflowCount: entry.overflowCount || 0,
    };
  }

  // 只让指定分页缓存失效
  function invalidatePage(state) {
    const entry = pages.get(makePageKey(state));

    if (entry && !entry.dirty) {
      entry.dirty = true;

      persistCache();
    }
  }

  // 让指定范围内的分页缓存失效
  function invalidatePages(predicate) {
    let changed = false;

    for (const entry of pages.values()) {
      if (predicate(entry)) {
        entry.dirty = true;

        changed = true;
      }
    }

    // 只有实际发生变化时才保存
    if (changed) {
      persistCache();
    }
  }

  // 清理所有关键词分页缓存
  function invalidateKeywordPages() {
    invalidatePages((entry) => Boolean(entry.keyword));
  }

  // 让指定 scope 的所有分页缓存失效
  function invalidateScopes(scopes) {
    const scopeSet = new Set(Array.isArray(scopes) ? scopes : [scopes]);

    invalidatePages((entry) => scopeSet.has(entry.scope));
  }

  // 让所有分类分页缓存失效
  function invalidateCategoryPages() {
    invalidateScopes(["category"]);
  }

  // 只让指定分类路径的分页缓存失效
  function invalidateCategoryPaths(paths) {
    const pathSet = new Set((paths || []).filter(Boolean));

    if (pathSet.size === 0) return;

    invalidatePages((entry) => entry.scope === "category" && pathSet.has(entry.category));
  }

  // ---------- 删除书签：精准失效相关缓存 ----------
  function invalidateDeletedBookmark(ids) {
    // 兼容单条 ID 和批量 ID
    const idList = (Array.isArray(ids) ? ids : [ids]).filter((id) => id !== null && id !== undefined && id !== "");
    // 没有有效 ID，不执行缓存失效
    if (idList.length === 0) return;

    const affectedScopes = new Set();
    const affectedCategories = new Set();

    let hasMissingRecord = false;

    // ---------- 1. 收集删除前的书签信息 ----------
    for (const id of idList) {
      const key = String(id);

      const record = records.get(key) || (Array.isArray(AppState.listData) ? AppState.listData.find((item) => String(item.id) === key) : null);

      if (!record) {
        hasMissingRecord = true;
        continue;
      }

      // ---------- 2. 判断主页和归档页 ----------
      if (record.status === "active") {
        affectedScopes.add("home");
      } else if (record.status === "archived") {
        affectedScopes.add("archive");
      } else {
        hasMissingRecord = true;
      }

      // ---------- 3. 判断收藏页 ----------
      if (Number(record.is_favorite) === 1) {
        affectedScopes.add("fav");
      }

      // ---------- 4. 收集原所属分类 ----------
      if (record.category_path) {
        affectedCategories.add(record.category_path);
      }
    }

    // ---------- 5. 精准失效相关分页缓存 ----------
    if (hasMissingRecord) {
      // 无法确定影响范围，保守失效所有分页
      invalidateAllPages();
    } else {
      invalidatePages((entry) => {
        // 所有关键词搜索缓存失效
        if (entry.keyword) {
          return true;
        }

        // 主页、收藏页、归档页
        if (affectedScopes.has(entry.scope)) {
          return true;
        }

        // 原所属分类
        if (entry.scope === "category" && affectedCategories.has(entry.category)) {
          return true;
        }

        return false;
      });
    }

    // ---------- 6. 设置删除保护标记 ----------
    for (const id of idList) {
      markBookmarkDeleted(id);
    }

    // 同步保存删除后的缓存
    persistCache();
  }

  // 让指定列表的第二页及以后缓存失效
  function invalidatePagesAfterFirst(state) {
    invalidatePages((entry) => entry.scope === state.scope && entry.category === (state.category || "") && entry.keyword === (state.keyword || "") && entry.pageSize === (Number(state.pageSize) || 20) && entry.page > 1);
  }

  // 让其他分页数量对应的缓存全部失效
  function invalidateOtherPageSizes(state) {
    const currentPageSize = Number(state.pageSize) || 20;

    invalidatePages((entry) => entry.scope === state.scope && entry.category === (state.category || "") && entry.keyword === (state.keyword || "") && entry.pageSize !== currentPageSize);
  }

  // ---------- 新书签插入第一页 ----------

  function prependToFirstPage(state, items, alreadyMerged = false) {
    const firstPageState = {
      ...state,
      page: 1,
    };

    // 暂不把新书签插入 keyword 结果，避免不匹配关键词
    if (firstPageState.keyword) {
      return {
        updated: false,
        reason: "keyword",
        added: 0,
      };
    }

    const entry = pages.get(makePageKey(firstPageState));

    if (!entry || entry.dirty) {
      return {
        updated: false,
        reason: "cache-miss",
        added: 0,
      };
    }

    const sharedItems = alreadyMerged ? items.filter(Boolean) : mergeLocalRecords(items);

    const existingIds = new Set(entry.ids);
    const newIds = [];

    // 找出真正不在第一页缓存中的新增记录
    for (const item of sharedItems) {
      const id = String(item.id);

      if (existingIds.has(id)) continue;

      existingIds.add(id);
      newIds.push(id);
    }

    if (newIds.length === 0) {
      return {
        updated: false,
        reason: "no-new-records",
        added: 0,
      };
    }

    // 合并原有记录和新增记录
    entry.ids = [...newIds, ...entry.ids];

    // =====================================================
    // 按照数据库排序规则重新排列第一页缓存
    // ORDER BY created_at DESC, id DESC
    // =====================================================

    entry.ids.sort((idA, idB) => {
      const itemA = records.get(idA);
      const itemB = records.get(idB);

      // 缺少记录的 ID 放在最后
      if (!itemA) return itemB ? 1 : 0;
      if (!itemB) return -1;

      // 1. created_at 降序
      const timeA = String(itemA.created_at || "");
      const timeB = String(itemB.created_at || "");

      if (timeA !== timeB) {
        return timeA < timeB ? 1 : -1;
      }

      // 2. created_at 相同时，id 降序
      const numericIdA = Number(itemA.id);
      const numericIdB = Number(itemB.id);

      return numericIdB - numericIdA;
    });

    // 累计总记录数
    entry.total += newIds.length;

    // 根据第一页实际缓存数量计算溢出数量
    entry.overflowCount = Math.max(0, entry.ids.length - entry.pageSize);

    // 重新计算总页数
    if (entry.total > 0) {
      const remainingCount = Math.max(0, entry.total - entry.ids.length);

      entry.totalPages = 1 + Math.ceil(remainingCount / entry.pageSize);
    } else {
      entry.totalPages = 0;
    }

    // 第一页发生变化，第二页及以后必须重新获取
    invalidatePagesAfterFirst(firstPageState);

    // 同步保存更新后的第一页及相关记录
    persistCache();

    return {
      updated: true,
      added: newIds.length,
      overflowCount: entry.overflowCount,
      total: entry.total,
      totalPages: entry.totalPages,
    };
  }

  // ---------- 分类树操作 ----------

  // 分类树重命名或移动时，同步更新缓存中的书签分类路径
  function updateCategoryTree(oldPath, newPath) {
    let updatedCount = 0;

    // ============================================================
    // 1. 更新共享书签记录中的分类路径
    // ============================================================

    for (const item of records.values()) {
      const oldCategoryPath = item.category_path || "";

      if (!isInsideTree(oldCategoryPath, oldPath)) {
        continue;
      }

      // 更新分类路径
      item.category_path = newPath + oldCategoryPath.slice(oldPath.length);
      // 登记本地分类路径修改
      markLocalBookmarkMutation(item.id);

      updatedCount++;
    }

    // ============================================================
    // 2. 更新分类分页缓存的分类路径
    // ============================================================

    const updatedPages = new Map();

    for (const entry of pages.values()) {
      if (entry.scope === "category" && isInsideTree(entry.category, oldPath)) {
        entry.category = newPath + entry.category.slice(oldPath.length);
      }

      updatedPages.set(makePageKey(entry), entry);
    }

    // 重建分页缓存 Map
    pages.clear();

    for (const [key, entry] of updatedPages) {
      pages.set(key, entry);
    }

    // ============================================================
    // 3. 记录本次分类路径变化
    // ============================================================

    categoryPathVersion++;

    categoryPathChanges.push({
      version: categoryPathVersion,
      oldPath,
      newPath,
    });

    // 立即清理当前没有任何请求需要的历史记录
    pruneCategoryPathChanges();

    // 同步保存分类路径变更
    persistCache();

    return updatedCount;
  }

  function removeCategoryTree(deletedPath, result = {}) {
    const deletedIds = new Set();

    // ---------- 1. 获取后端统计结果 ----------

    const deletedBookmarks = Number(result.deleted_bookmarks) || 0;
    const deletedHome = Number(result.deleted_home) || 0;
    const deletedArchive = Number(result.deleted_archive) || 0;
    const deletedFavorites = Number(result.deleted_favorites) || 0;

    // ---------- 2. 收集并删除本地缓存中的书签记录 ----------

    for (const [id, item] of records) {
      const categoryPath = item.category_path || "";

      if (isInsideTree(categoryPath, deletedPath)) {
        deletedIds.add(String(id));
      }
    }

    // 同时检查当前页面数据，避免共享 records 中没有对应记录
    // 但 AppState.listData 中仍然存在该书签的情况
    if (Array.isArray(AppState.listData)) {
      for (const item of AppState.listData) {
        const categoryPath = item.category_path || "";

        if (isInsideTree(categoryPath, deletedPath)) {
          deletedIds.add(String(item.id));
        }
      }
    }

    // ---------- 设置删除保护标记 ----------

    // 统一处理共享记录和当前页面中收集到的书签 ID
    for (const id of deletedIds) {
      markBookmarkDeleted(id);
    }

    // ---------- 3. 精准处理分页缓存 ----------

    for (const entry of pages.values()) {
      // 从分页 ID 中移除已经删除的书签
      entry.ids = entry.ids.filter((id) => !deletedIds.has(String(id)));

      // 3.1 关键词搜索缓存
      // 只要确实删除了书签，关键词缓存就失效
      if (deletedBookmarks > 0 && entry.keyword) {
        entry.dirty = true;
        continue;
      }

      // 3.2 主页缓存
      if (entry.scope === "home" && deletedHome > 0) {
        entry.dirty = true;
        continue;
      }

      // 3.3 收藏缓存
      if (entry.scope === "fav" && deletedFavorites > 0) {
        entry.dirty = true;
        continue;
      }

      // 3.4 归档缓存
      if (entry.scope === "archive" && deletedArchive > 0) {
        entry.dirty = true;
        continue;
      }

      // 3.5 被删除分类及其子分类的分页缓存
      if (entry.scope === "category" && isInsideTree(entry.category, deletedPath)) {
        entry.dirty = true;
        continue;
      }
    }

    // 同步保存分类树删除后的缓存
    persistCache();

    return deletedIds;
  }

  // ---------- 全部缓存管理 ----------

  // 让所有分页缓存失效
  function invalidateAllPages() {
    let changed = false;

    for (const entry of pages.values()) {
      if (!entry.dirty) {
        entry.dirty = true;

        changed = true;
      }
    }

    if (changed) {
      persistCache();
    }
  }

  // 清空全部缓存
  function clear() {
    // 缓存代数递增
    // 之前发出的请求即使返回，也不能再写入缓存
    cacheEpoch++;

    records.clear();
    pages.clear();

    // 清理书签版本和删除标记
    recordVersions.clear();
    deletedRecords.clear();

    // 增加本地版本，确保旧请求不会与清空后的状态混淆
    localMutationVersion++;

    // 清除后端版本记录
    persistedDataVersion = null;

    // 同步清除 localStorage
    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch (error) {
      console.warn("[BookmarkCache] 本地缓存清除失败：", error);
    }
  }

  // ============================================================
  // BookmarkCache 初始化
  // 页面加载时优先恢复 localStorage 缓存
  // ============================================================

  restoreCache();

  // ---------- 对外公开的方法 ----------

  return {
    records,
    pages,
    // localStorage 持久化
    persistCache,
    restoreCache,
    getPersistedDataVersion,
    setPersistedDataVersion,
    // 列表请求并发保护
    beginListRequest,
    endListRequest,
    makePageKey,
    mergeRecords,
    savePage,
    getPage,
    invalidatePage,
    updateBookmarkFields,
    registerLocalBookmark,
    updateBookmarkFavorite,
    updateBookmarkStatus,
    updateBookmarkCategory,
    invalidateScopes,
    invalidateCategoryPages,
    invalidateCategoryPaths,
    invalidateDeletedBookmark,
    invalidatePagesAfterFirst,
    invalidateOtherPageSizes,
    prependToFirstPage,
    updateCategoryTree,

    // 分类路径版本管理
    getCategoryPathVersion,
    beginCategoryPathRequest,
    endCategoryPathRequest,
    rebaseCategoryPaths,
    hasCategoryPathChangedSince,

    removeCategoryTree,
    invalidateKeywordPages,
    invalidateAllPages,
    clear,
  };
})();

// ===============================
// 公共操作图标
// ===============================
const MOVE_SVG = `<svg class="w-4 h-4 inline-block" viewBox="0 0 1024 1024" version="1.1" xmlns="http://www.w3.org/2000/svg"><path d="M514.64 511m-84.76 0a84.76 84.76 0 1 0 169.52 0 84.76 84.76 0 1 0-169.52 0Z" fill="#1AD8E2"></path><path d="M661.36 190.85L548.54 78a47.85 47.85 0 0 0-32-14c-1.21-0.09-2.43-0.15-3.66-0.15A48.95 48.95 0 0 0 478.58 78L365.77 190.85a48 48 0 0 0 0 67.88 48 48 0 0 0 67.88 0l31.21-31.21v115.22a48 48 0 0 0 48 48 48 48 0 0 0 48-48V226.11l32.61 32.62a48 48 0 0 0 67.89 0 48 48 0 0 0 0-67.88zM364.23 832.86l112.82 112.81a47.82 47.82 0 0 0 32 14c1.21 0.09 2.43 0.15 3.66 0.15A48.9 48.9 0 0 0 547 945.67l112.83-112.81a48 48 0 0 0 0-67.88 48 48 0 0 0-67.89 0l-31.21 31.2V681a48 48 0 0 0-48-48 48 48 0 0 0-48 48v116.59L432.12 765a48 48 0 0 0-67.89 0 48 48 0 0 0 0 67.86zM831.12 663.76L943.93 551a47.86 47.86 0 0 0 14-32c0.09-1.21 0.15-2.43 0.15-3.67A48.86 48.86 0 0 0 943.93 481L831.12 368.17a48 48 0 0 0-67.89 0 48 48 0 0 0 0 67.88l31.21 31.21H679.23a48 48 0 0 0-48 48 48 48 0 0 0 48 48h116.62l-32.62 32.62a48 48 0 0 0 0 67.88 48 48 0 0 0 67.89 0zM187.88 366.64L75.06 479.45a47.82 47.82 0 0 0-14 32c-0.1 1.21-0.16 2.43-0.16 3.67a48.86 48.86 0 0 0 14.17 34.27l112.81 112.84a48 48 0 0 0 67.88 0 48 48 0 0 0 0-67.88l-31.21-31.21h115.21a48 48 0 0 0 48-48 48 48 0 0 0-48-48H223.14l32.62-32.62a48 48 0 0 0 0-67.88 48 48 0 0 0-67.88 0z" fill="#2C77E5"></path></svg>`;
const TRASH_SVG = `<svg class="w-4 h-4 inline-block" viewBox="0 0 1024 1024" version="1.1" xmlns="http://www.w3.org/2000/svg"><path d="M835.226046 328.70941a44.817364 44.817364 0 0 0-45.10981 44.524918v513.681565a48.107383 48.107383 0 0 1-48.546052 47.814937H282.356704a48.107383 48.107383 0 0 1-48.546051-47.814937V373.234328c0-24.565472-20.178781-44.524918-45.109811-44.524918s-45.182922 19.959446-45.182921 44.524918v513.681565c0 75.377981 62.144795 136.645438 138.69256 136.645438h459.140369c76.547765 0 138.69256-61.267457 138.69256-136.645438V373.234328a44.598029 44.598029 0 0 0-44.817364-44.524918z m-165.597601 447.881194v-403.57561a44.817364 44.817364 0 0 0-45.182922-44.451807 44.744252 44.744252 0 0 0-44.963587 44.451807v403.57561c0 24.565472 20.251892 44.451806 45.182922 44.451806a44.598029 44.598029 0 0 0 44.963587-44.451806z m-225.183493 0v-403.57561a44.817364 44.817364 0 0 0-45.10981-44.451807 44.817364 44.817364 0 0 0-45.182922 44.451807v403.57561c0 24.565472 20.251892 44.451806 45.182922 44.451806 24.857918 0 45.10981-19.886334 45.10981-44.451806z m534.152792-592.13023h-148.635728v-51.178066C829.962016 59.732115 769.352563 0 694.705698 0H329.001856C254.428102 0 193.818649 59.732115 193.818649 133.282308v51.178066H45.10981c-24.93103 0-45.10981 19.959446-45.10981 44.524918s20.178781 44.451806 45.10981 44.451806h933.341711c24.93103 0 45.10981-19.886334 45.10981-44.451806s-20.032557-44.524918-44.963587-44.524918z m-238.709125 0H284.111381v-51.178066c0-24.565472 20.178781-44.451806 45.10981-44.451807h365.484507c24.93103 0 45.182922 19.886334 45.182921 44.451807v51.178066z" fill="currentColor"></path></svg>`;
window.TRASH_SVG = TRASH_SVG;
// 取消归档图标
const UNARCHIVE_SVG = `<svg class="w-4 h-4 inline-block" viewBox="0 0 1024 1024" version="1.1" xmlns="http://www.w3.org/2000/svg"><path d="M715.370768 36.868146v1.535994a36.710246 36.710246 0 0 1-36.863845 36.863845h-332.798602a36.710246 36.710246 0 0 1-36.863845-36.863845v-1.535994a36.710246 36.710246 0 0 1 36.863845-36.863845h332.286604a36.812645 36.812645 0 0 1 37.375843 36.863845zM1023.593474 358.402796a101.017176 101.017176 0 0 0-2.047991-17.919925 101.273175 101.273175 0 0 0-31.743867-59.391751 95.743598 95.743598 0 0 0-63.999731-26.11189H105.58133c-6.143974 0-11.775951 0.511998-17.919925 1.023996a95.692398 95.692398 0 0 0-51.199785 23.039903A99.481182 99.481182 0 0 0 0.058573 359.426791v450.04611c0 16.895929 0.511998 33.27986 1.023995 50.175789a92.159613 92.159613 0 0 0 26.111891 61.439742 101.119575 101.119575 0 0 0 77.311675 32.767863h814.076581a103.269966 103.269966 0 0 0 74.239688-30.207874 101.221975 101.221975 0 0 0 30.207873-74.239688c1.023996-168.447293 1.023996-323.070643 0.563198-491.005937z m-72.191697 477.693993a50.431788 50.431788 0 0 1-49.151793 48.639796H120.429267a51.199785 51.199785 0 0 1-49.151793-37.887841 43.929415 43.929415 0 0 1-1.023996-11.775951c0-166.399301-0.511998-295.422759 0-461.82206a48.639796 48.639796 0 0 1 43.007819-48.127798c7.16797-0.511998 14.33594-1.023996 20.991912-1.023995h763.900792a50.175789 50.175789 0 0 1 51.199785 35.839849 35.327852 35.327852 0 0 1 2.047991 12.799946zM869.994119 158.723634a37.785441 37.785441 0 0 1-37.887841 37.887841H191.596968a37.887841 37.887841 0 1 1 0-75.775682h640.50931a38.451039 38.451039 0 0 1 37.887841 37.887841z" fill="#d4237a"></path><path d="M555.269041 604.161763l161.125723-161.125723a30.719871 30.719871 0 0 0 0-43.263818 31.078269 31.078269 0 0 0-43.263818 0L512.056422 561.102744 350.8283 399.925821a31.078269 31.078269 0 0 0-43.263819 0 30.719871 30.719871 0 0 0 0 43.263818L468.741404 604.161763l-161.176923 161.330523a30.719871 30.719871 0 1 0 43.263819 43.468617L512.056422 647.579181 673.130946 808.960903a30.719871 30.719871 0 1 0 43.263818-43.263818z" fill="#d4237a"></path></svg>`;
// 归档图标
const ARCHIVE_SVG = `<svg class="w-4 h-4 inline-block" viewBox="0 0 1024 1024" version="1.1" xmlns="http://www.w3.org/2000/svg"><path d="M273.066667 68.266667a102.4 102.4 0 0 0-102.4 102.4v74.069333A102.434133 102.434133 0 0 0 102.4 341.333333v74.069334A102.434133 102.434133 0 0 0 34.133333 512v273.066667a170.666667 170.666667 0 0 0 170.666667 170.666666h614.4a170.666667 170.666667 0 0 0 170.666667-170.666666v-273.066667a102.434133 102.434133 0 0 0-68.266667-96.597333V341.333333a102.434133 102.434133 0 0 0-68.266667-96.597333V170.666667a102.4 102.4 0 0 0-102.4-102.4H273.066667z m580.266666 341.333333h-204.8a34.133333 34.133333 0 0 0-34.133333 34.133333 102.4 102.4 0 1 1-204.8 0 34.133333 34.133333 0 0 0-34.133333-34.133333H170.666667v-68.266667a34.133333 34.133333 0 0 1 34.133333-34.133333h614.4a34.133333 34.133333 0 0 1 34.133333 34.133333v68.266667zM136.533333 477.866667h208.213334a170.734933 170.734933 0 0 0 334.506666 0H887.466667a34.133333 34.133333 0 0 1 34.133333 34.133333v273.066667a102.4 102.4 0 0 1-102.4 102.4H204.8a102.4 102.4 0 0 1-102.4-102.4v-273.066667a34.133333 34.133333 0 0 1 34.133333-34.133333z m648.533334-238.933334H238.933333V170.666667a34.133333 34.133333 0 0 1 34.133334-34.133334h477.866666a34.133333 34.133333 0 0 1 34.133334 34.133334v68.266666zM375.466667 750.933333a34.133333 34.133333 0 0 1 34.133333-34.133333h204.8a34.133333 34.133333 0 1 1 0 68.266667h-204.8a34.133333 34.133333 0 0 1-34.133333-34.133334z" fill="#12ab2d"></path></svg>`;
/* ============================================================
 * 显示设置：列数、标题、描述、标签
 * ============================================================ */

const displaySettings = {
  // 优先读取上次保存的列数
  columns: (() => {
    const savedColumns = localStorage.getItem("linkmind_columns");

    if (savedColumns !== null) {
      const columns = Number(savedColumns);

      if (Number.isInteger(columns) && columns >= 1 && columns <= 6) {
        return columns;
      }
    }

    // 首次打开：手机端默认 2 列，电脑端默认 5 列
    return window.matchMedia("(max-width: 640px)").matches ? 2 : 5;
  })(),

  // 读取上次保存的显示状态
  showTitle: localStorage.getItem("linkmind_showTitle") !== "false",
  showDescription: localStorage.getItem("linkmind_showDescription") !== "false",
  showTags: localStorage.getItem("linkmind_showTags") !== "false",
};

const displaySettingsBtn = document.getElementById("displaySettingsBtn");
const displaySettingsDropdown = document.getElementById("displaySettingsDropdown");
const columnCountSlider = document.getElementById("columnCountSlider");
const columnCountText = document.getElementById("columnCountText");

const showTitleToggle = document.getElementById("showTitleToggle");
const showDescriptionToggle = document.getElementById("showDescriptionToggle");
const showTagsToggle = document.getElementById("showTagsToggle");

// ============================================================
// 每页显示数量设置
// ============================================================

const pageSizeSelect = document.getElementById("pageSizeSelect");

// 初始化下拉框，显示上次保存的分页数量
if (pageSizeSelect) {
  pageSizeSelect.value = String(AppState.pageSize);

  pageSizeSelect.addEventListener("change", () => {
    const newPageSize = Number(pageSizeSelect.value);

    // 数量没有变化，不重复加载
    if (newPageSize === AppState.pageSize) return;

    // 更新每页显示数量
    AppState.pageSize = newPageSize;

    // 保存分页数量，下次打开浏览器继续使用
    localStorage.setItem("linkmind_pageSize", newPageSize);

    // 切换分页数量后，回到第一页
    AppState.page = 1;

    // 重新加载链接列表
    loadCards();
  });
}

// 点击显示按钮，展开或收起设置面板
displaySettingsBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  displaySettingsDropdown.classList.toggle("hidden");
});

// 点击下拉框内部不收起
displaySettingsDropdown.addEventListener("click", (e) => {
  e.stopPropagation();
});

// 自动消失的操作提示
function showActionToast(message, duration = 3000) {
  let toast = document.getElementById("actionToast");

  if (!toast) {
    toast = document.createElement("div");
    toast.id = "actionToast";

    Object.assign(toast.style, {
      position: "fixed",
      left: "50%",
      bottom: "40px",
      transform: "translateX(-50%) translateY(10px)",
      padding: "12px 20px",
      background: "rgba(30, 41, 59, 0.95)",
      color: "#fff",
      fontSize: "14px",
      borderRadius: "10px",
      boxShadow: "0 4px 15px rgba(0,0,0,0.2)",
      zIndex: "999999",
      opacity: "0",
      transition: "opacity 0.25s ease, transform 0.25s ease",
      pointerEvents: "none",
      maxWidth: "90%",
      textAlign: "center",
      whiteSpace: "normal",
    });

    document.body.appendChild(toast);
  }

  clearTimeout(toast.hideTimer);

  toast.textContent = message;
  toast.style.opacity = "1";
  toast.style.transform = "translateX(-50%) translateY(0)";

  toast.hideTimer = setTimeout(() => {
    toast.style.opacity = "0";
    toast.style.transform = "translateX(-50%) translateY(10px)";
  }, duration);
}

// 统一关闭显示设置菜单
function closeDisplaySettingsDropdown() {
  displaySettingsDropdown.classList.add("hidden");
}

// 捕获阶段监听：即使其他按钮调用 stopPropagation()，也能正常关闭
document.addEventListener(
  "click",
  (e) => {
    const target = e.target;

    // 点击“显示”按钮本身：不关闭，交给按钮自己的展开/折叠逻辑处理
    if (displaySettingsBtn.contains(target)) return;

    // 点击显示设置菜单内部：不关闭
    if (displaySettingsDropdown.contains(target)) return;

    // 点击其他任何位置：关闭显示设置菜单
    closeDisplaySettingsDropdown();
  },
  true,
);

// 应用显示设置
function applyDisplaySettings() {
  // 控制卡片列数
  cardsContainer.style.gridTemplateColumns = `repeat(${displaySettings.columns}, minmax(0, 1fr))`;

  // 更新卡片标题
  cardsContainer.querySelectorAll(".card-title").forEach((el) => {
    el.style.display = displaySettings.showTitle ? "" : "none";
  });

  // 更新卡片描述
  cardsContainer.querySelectorAll(".card-description").forEach((el) => {
    el.style.display = displaySettings.showDescription ? "" : "none";
  });

  // 更新卡片标签
  cardsContainer.querySelectorAll(".card-tags").forEach((el) => {
    el.style.display = displaySettings.showTags ? "" : "none";
  });
}
// 页面初始化：同步滑块、数字和显示选项
columnCountSlider.value = displaySettings.columns;
columnCountText.textContent = displaySettings.columns;

// 同步三个显示开关的勾选状态
showTitleToggle.checked = displaySettings.showTitle;
showDescriptionToggle.checked = displaySettings.showDescription;
showTagsToggle.checked = displaySettings.showTags;

// 应用上次保存的显示设置
applyDisplaySettings();

// 列数滑块
columnCountSlider.addEventListener("input", (e) => {
  displaySettings.columns = Number(e.target.value);

  // 同步显示当前列数
  columnCountText.textContent = displaySettings.columns;

  // 保存当前列数
  localStorage.setItem("linkmind_columns", displaySettings.columns);

  // 应用列数
  applyDisplaySettings();
});

// 标题开关
showTitleToggle.addEventListener("change", () => {
  displaySettings.showTitle = showTitleToggle.checked;

  // 保存标题显示状态
  localStorage.setItem("linkmind_showTitle", displaySettings.showTitle);

  applyDisplaySettings();
});

// 描述开关
showDescriptionToggle.addEventListener("change", () => {
  displaySettings.showDescription = showDescriptionToggle.checked;

  // 保存描述显示状态
  localStorage.setItem("linkmind_showDescription", displaySettings.showDescription);

  applyDisplaySettings();
});

// 标签开关
showTagsToggle.addEventListener("change", () => {
  displaySettings.showTags = showTagsToggle.checked;

  // 保存标签显示状态
  localStorage.setItem("linkmind_showTags", displaySettings.showTags);

  applyDisplaySettings();
});

// 获取卡片标签
function getItemTags(item) {
  const raw = item.tags;

  if (!raw) return [];

  if (Array.isArray(raw)) {
    return raw.map((tag) => (typeof tag === "object" ? tag.name || tag.label || "" : tag)).filter(Boolean);
  }

  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);

      if (Array.isArray(parsed)) {
        return parsed.map((tag) => (typeof tag === "object" ? tag.name || tag.label || "" : tag)).filter(Boolean);
      }
    } catch (e) {}

    return raw
      .split(/[,，]/)
      .map((tag) => tag.trim())
      .filter(Boolean);
  }

  return [];
}

// ============================================================
// 手机端点击卡片标题，向左滚动显示完整文字
// ============================================================

document.addEventListener("click", function (e) {
  // 仅在手机端生效
  if (!window.matchMedia("(max-width: 767px)").matches) return;

  // 判断是否点击了卡片标题
  const title = e.target.closest(".card-title");
  if (!title) return;

  const wrapper = title.parentElement;

  // 计算标题超出容器的距离
  const distance = title.scrollWidth - wrapper.clientWidth;

  // 标题没有超出容器宽度时，不执行滚动
  if (distance <= 0) return;

  // 如果之前正在滚动，先取消之前的动画
  if (title._scrollAnimation) {
    title._scrollAnimation.cancel();
  }

  // 从最前面滚动到最后，再返回最前面
  title._scrollAnimation = title.animate([{ transform: "translateX(0)" }, { transform: `translateX(-${distance}px)`, offset: 0.85 }, { transform: "translateX(0)" }], {
    duration: Math.max(3000, distance * 20),
    easing: "linear",
    fill: "none",
  });
});

// ====================================================
// loadCards 请求序号管理
// 按分页缓存键分别管理，避免同一分页的新旧请求互相覆盖
// ====================================================

const listRequestVersions = new Map();

function createListRequest(requestKey) {
  const version = (listRequestVersions.get(requestKey) || 0) + 1;

  listRequestVersions.set(requestKey, version);

  return version;
}

function isLatestListRequest(requestKey, version) {
  return listRequestVersions.get(requestKey) === version;
}

// ============================================================
// 数据版本校验状态
// ============================================================

let dataVersionCheckPromise = null;

// 当前已确认的后端数据版本号
let verifiedDataVersion = null;

// 当前正在执行的批量保存版本号上下文
// 用于避免批量保存期间的普通版本校验误判
let activeBatchDataVersionContext = null;

// 版本校验请求代次
// 用于阻止已经过期的请求覆盖最新状态
let dataVersionCheckGeneration = 0;

// 当前会话已收到的最高写入版本号
// 防止多个写入请求响应乱序导致版本回退
let highestWriteDataVersion = null;

// ========================================================
// 批量保存期间暂缓普通版本校验
//
// 批量保存自身会连续增加服务器版本号，
// 不能把这些尚未统一确认的变化当成外部版本异常。
//
// 批量结束后由 finalizeBatchDataVersion()
// 统一校验服务器最终版本号。
// ========================================================

function checkDataVersion() {
  // ========================================================
  // 批量保存期间暂缓普通版本校验
  // ========================================================

  if (activeBatchDataVersionContext) {
    return Promise.resolve({
      version: activeBatchDataVersionContext.startVersion,
      changed: false,
    });
  }

  // 已经确认过版本号，直接复用
  if (verifiedDataVersion !== null) {
    return Promise.resolve({
      version: verifiedDataVersion,
      changed: false,
    });
  }

  // 已有校验请求正在执行，共享同一个请求
  if (dataVersionCheckPromise) {
    return dataVersionCheckPromise;
  }

  // 记录本次请求的代次
  const requestGeneration = dataVersionCheckGeneration;

  const checkPromise = (async () => {
    try {
      const response = await fetch("/api/data-version", {
        cache: "no-store",
      });

      if (!response.ok) {
        throw new Error("数据版本校验请求失败");
      }

      const result = await response.json();

      const serverVersion = Number(result?.version);

      if (!result?.success || !Number.isSafeInteger(serverVersion) || serverVersion < 0) {
        throw new Error("获取数据版本号失败");
      }

      // 请求期间如果发生过写入操作，
      // 当前校验请求已经过期，不能再修改版本状态
      if (requestGeneration !== dataVersionCheckGeneration) {
        throw new Error("数据版本校验请求已过期");
      }

      const localVersion = BookmarkCache.getPersistedDataVersion();

      // 本地没有版本号，无法确认现有缓存是否有效
      if (localVersion === null) {
        // 失效所有分页缓存，避免旧数据被后续使用
        BookmarkCache.invalidateAllPages();

        return {
          version: serverVersion,
          changed: true,
        };
      }

      // 后端版本与本地版本不一致
      if (serverVersion !== localVersion) {
        // 再次确认请求没有过期
        if (requestGeneration !== dataVersionCheckGeneration) {
          throw new Error("数据版本校验请求已过期");
        }

        // 版本不一致，失效所有分页缓存
        BookmarkCache.invalidateAllPages();

        return {
          version: serverVersion,
          changed: true,
        };
      }

      // 版本一致，确认当前版本
      verifiedDataVersion = serverVersion;

      return {
        version: serverVersion,
        changed: false,
      };
    } catch (error) {
      // 只处理仍然有效的请求
      // 过期请求不能清除新请求的状态
      if (requestGeneration === dataVersionCheckGeneration && dataVersionCheckPromise === checkPromise) {
        dataVersionCheckPromise = null;
      }

      throw error;
    }
  })();

  dataVersionCheckPromise = checkPromise;

  return checkPromise;
}

// ============================================================
// 处理写入接口返回的数据版本号
//
// 规则：
// 1. 本地版本为空：不推进版本
// 2. 服务端版本等于本地版本：确认当前版本
// 3. 服务端版本恰好比本地版本大 1：安全推进版本
// 4. 服务端版本跳跃：失效所有分页缓存
// 5. 服务端版本小于本地版本：忽略旧响应
// 6. 忽略低于已收到最高写入版本号的旧响应
//
// 同时让之前正在执行的版本校验请求失效
// ============================================================
function handleWriteDataVersion(serverVersion, batchVersionContext = null, storeData = null) {
  serverVersion = Number(serverVersion);

  // 检查服务端版本号是否合法
  if (!Number.isSafeInteger(serverVersion) || serverVersion < 0) {
    if (batchVersionContext) {
      batchVersionContext.uncertain = true;
    }

    return false;
  }

  // ========================================================
  // 批量保存专用处理
  // ========================================================

  if (batchVersionContext) {
    // 起始版本不可靠时，不允许使用批量缓存保留机制
    if (!batchVersionContext.safe) {
      return false;
    }

    // 只有真正新增并且返回完整记录的书签，
    // 才能登记为本批次产生的版本号
    if (storeData && !storeData.duplicate && storeData.record) {
      batchVersionContext.insertedVersions.push(serverVersion);

      return true;
    }

    // 重复记录不增加版本号，不登记
    if (storeData && storeData.duplicate) {
      return true;
    }

    // 其他无法确认的情况
    batchVersionContext.uncertain = true;

    return false;
  }

  // ========================================================
  // 普通单条保存：保留原有处理逻辑
  // ========================================================

  // 忽略响应乱序产生的旧版本
  if (highestWriteDataVersion !== null && serverVersion < highestWriteDataVersion) {
    return false;
  }

  // 记录当前收到的最高写入版本号
  highestWriteDataVersion = serverVersion;

  // 之前发出的版本校验请求全部作废
  dataVersionCheckGeneration++;

  // 清除旧的校验 Promise
  dataVersionCheckPromise = null;

  const localVersion = BookmarkCache.getPersistedDataVersion();

  // 本地没有可靠的版本号，不能直接推进
  if (localVersion === null) {
    verifiedDataVersion = null;

    return false;
  }

  // 服务端返回的是较旧版本，不允许回退
  if (serverVersion < localVersion) {
    return false;
  }

  // 服务端版本与本地版本一致
  if (serverVersion === localVersion) {
    verifiedDataVersion = serverVersion;

    return true;
  }

  // 服务端版本恰好增加 1
  if (serverVersion === localVersion + 1) {
    BookmarkCache.setPersistedDataVersion(serverVersion);

    verifiedDataVersion = serverVersion;

    return true;
  }

  // 服务端版本发生跳跃
  // 说明本地可能遗漏了其他写入操作
  BookmarkCache.invalidateAllPages();

  verifiedDataVersion = null;

  return false;
}

async function loadCards(options = {}) {
  const forceRefresh = options.forceRefresh === true;

  // 保存本次请求对应的状态快照
  const requestState = {
    scope: AppState.scope,
    category: AppState.category,
    keyword: AppState.keyword,
    page: AppState.page,
    pageSize: AppState.pageSize,
  };

  const requestKey = BookmarkCache.makePageKey(requestState);

  // 为当前分页生成新的请求序号
  const requestVersion = createListRequest(requestKey);

  // 显示加载中
  cardsContainer.innerHTML = '<p class="text-slate-500 col-span-full text-center py-12 animate-pulse">⏳ 加载中...</p>';
  paginationBar.classList.add("hidden");

  // 强制刷新时，让当前页原有缓存失效
  if (forceRefresh) {
    BookmarkCache.invalidatePage(requestState);
  }

  // 全局列表请求令牌
  // 只有真正请求 /api/list 时才创建
  let requestToken = null;

  try {
    let result = null;

    // ====================================================
    // 1. 优先校验后端全局数据版本
    // ====================================================

    let versionInfo = null;

    try {
      versionInfo = await checkDataVersion();
    } catch (versionError) {
      // 版本校验失败：
      // 不直接中断页面加载，允许暂时使用已有缓存
      // 但不会将未验证的缓存认定为版本一致
      console.warn("数据版本校验失败，将暂时使用现有缓存：", versionError);
    }

    // ====================================================
    // 检查版本校验期间，本次请求是否已经过期
    // 避免旧请求继续请求 /api/list
    // ====================================================

    if (BookmarkCache.makePageKey(AppState) !== requestKey || !isLatestListRequest(requestKey, requestVersion)) {
      return;
    }

    // ====================================================
    // 2. 优先读取本地书签缓存
    // ====================================================

    // 强制刷新或版本不一致时，不读取旧缓存
    const cachedPage = forceRefresh || versionInfo?.changed ? null : BookmarkCache.getPage(requestState);

    if (cachedPage) {
      // 命中缓存，不请求 /api/list
      result = {
        success: true,
        data: cachedPage.data,
        total: cachedPage.total,
        totalPages: cachedPage.totalPages,
      };
    } else {
      // ====================================================
      // 3. 缓存不存在、版本不一致或强制刷新
      // 才请求后端 /api/list
      // ====================================================

      let fetchUrl = `/api/list?scope=${requestState.scope}` + `&page=${requestState.page}` + `&pageSize=${requestState.pageSize}`;

      if (requestState.scope === "category" && requestState.category) {
        fetchUrl += `&category=${encodeURIComponent(requestState.category)}`;
      }

      if (requestState.keyword) {
        fetchUrl += `&keyword=${encodeURIComponent(requestState.keyword)}`;
      }

      // ====================================================
      // 第一页发生溢出时，修正第二页及以后的 OFFSET
      // ====================================================

      if (requestState.page > 1) {
        // 获取当前列表对应的第一页状态
        const firstPageState = {
          ...requestState,
          page: 1,
        };

        // 读取第一页缓存中的溢出数量
        const firstPageCache = BookmarkCache.getPage(firstPageState);

        const overflowCount = firstPageCache?.overflowCount || 0;

        // 只有第一页存在溢出时，才向后端传递参数
        if (overflowCount > 0) {
          fetchUrl += `&overflowCount=${overflowCount}`;
        }
      }

      // ====================================================
      // 登记本次全局列表请求
      // 只有真正请求后端时才登记
      // ====================================================

      requestToken = BookmarkCache.beginListRequest();

      // ====================================================
      // 登记本次分类路径请求
      // ====================================================

      const categoryPathRequest = BookmarkCache.beginCategoryPathRequest();

      try {
        // ====================================================
        // 请求后端列表
        // ====================================================

        const res = await fetch(fetchUrl);

        result = await res.json();

        // ====================================================
        // 检查请求序号
        // 如果同一分页已经有更新的请求，
        // 当前请求属于旧请求，不再处理返回结果
        // ====================================================

        if (!isLatestListRequest(requestKey, requestVersion)) {
          return;
        }

        if (!result.success) {
          throw new Error(result.error || "获取列表失败");
        }

        // ====================================================
        // 先修正旧请求返回的分类路径
        // ====================================================

        result.data = BookmarkCache.rebaseCategoryPaths(result.data || [], categoryPathRequest.version);

        // ====================================================
        // 判断本次分类请求期间，分类路径是否发生过变化
        // ====================================================

        const categoryPathChanged = requestState.scope === "category" && BookmarkCache.hasCategoryPathChangedSince(requestState.category, categoryPathRequest.version);

        // ====================================================
        // 保存请求结果
        // ====================================================

        if (categoryPathChanged) {
          // 分类路径已经变化：
          // 只合并共享书签记录，不再创建旧路径分页缓存
          result.data = BookmarkCache.mergeRecords(result.data || [], requestToken);
        } else {
          // 分类路径没有变化：
          // 正常保存分页缓存
          result.data = BookmarkCache.savePage(requestState, result.data || [], result.total, result.totalPages, requestToken);

          // 如果强制刷新的是第一页，
          // 让同一列表的第二页及以后缓存失效
          if (forceRefresh && requestState.page === 1) {
            BookmarkCache.invalidatePagesAfterFirst(requestState);
          }
        }

        // ====================================================
        // 后端版本不一致时：
        // 列表请求成功后，更新本地缓存对应的后端版本号
        // ====================================================

        if (versionInfo?.changed) {
          BookmarkCache.setPersistedDataVersion(versionInfo.version);

          // 标记当前页面已经完成版本校验
          verifiedDataVersion = versionInfo.version;
        }
      } finally {
        // ====================================================
        // 请求结束后释放登记
        // 无论请求成功、失败还是 JSON 解析异常，都会执行
        // ====================================================

        BookmarkCache.endCategoryPathRequest(categoryPathRequest);
      }
    }

    // ====================================================
    // 更新页面前进行双重检查
    // 1. 当前页面是否仍然是本次请求对应的分页
    // 2. 本次请求是否仍然是该分页的最新请求
    // ====================================================

    if (BookmarkCache.makePageKey(AppState) !== requestKey || !isLatestListRequest(requestKey, requestVersion)) {
      return;
    }

    // ====================================================
    // 3. 使用缓存或后端返回的数据
    // ====================================================

    AppState.listData = result.data || [];

    const totalPages = Number(result.totalPages) || 0;

    // 清空全选状态
    AppState.isSelectAll = false;
    AppState.selectedIds.clear();
    updateBatchToolbar();

    if (AppState.listData.length === 0) {
      cardsContainer.innerHTML = '<p class="text-slate-500 col-span-full text-center py-12">还没有收藏任何链接</p>';
      renderPagination(AppState.page, totalPages);
      return;
    }

    // ====================================================
    // 4. 从这里开始保留你原来的卡片渲染代码
    // ====================================================

    // 渲染卡片
    cardsContainer.innerHTML = AppState.listData
      .map((item) => {
        const isAudio = (item.file_type || "").startsWith("audio/");
        // 收藏与归档状态
        const isFav = item.is_favorite === 1;
        const isArchived = item.status === "archived";
        // 提取链接域名
        let hostname = "";

        try {
          hostname = new URL(item.url).hostname;
        } catch (e) {
          hostname = item.url || "";
        }

        // 优先使用原图片地址；原地址已清空时，直接使用 Oracle 备份图片
        const imageSrc = item.image_url || (item.img_file_id ? `${ORACLE_DOMAIN}/image/${item.img_file_id}` : "");

        return `
<div class="card relative group" data-id="${item.id}">

    <!-- 左上角复选框：放在图片点击区域外面 -->
    <div class="absolute top-2 left-2 z-20">
        <input type="checkbox"
               class="card-checkbox w-5 h-5 rounded cursor-pointer accent-blue-500"
               data-id="${item.id}">
    </div>

    <!-- 图片区域 -->
	<div class="card-img-container relative">
    <!-- <div class="card-img-container relative cursor-pointer"
         onclick="window.open('${item.url}', '_blank')">  -->

        <!-- 图片右下角：标签 -->
        <div class="card-tags absolute bottom-2 right-2 z-10 flex flex-wrap justify-end gap-1">
            ${getItemTags(item)
              .map((tag) => `<span class="text-xs text-white bg-slate-900/80 backdrop-blur-sm px-2 py-1 rounded-md shadow">${tag}</span>`)
              .join("")}
        </div>
		
                            
                                ${
                                  imageSrc
                                    ? `
                                    <img
                                        src="${imageSrc}"
                                        class="card-img"
                                        referrerpolicy="no-referrer"
                                        data-bookmark-id="${item.id}"
                                        data-img-file-id="${item.img_file_id || ""}"
                                        data-has-external-image="${item.image_url ? "1" : "0"}"
                                        onerror="handleBookmarkImageError(this)"
                                    >
                                `
                                    : `<div class="text-4xl">🔗</div>`
                                }
                            </div>
<div class="px-1 pt-1 pb-0.5 flex flex-col flex-1">

<!-- 卡片标题：手机端点击后向左滚动 -->
<div class="card-title-wrapper w-full overflow-hidden whitespace-nowrap mb-0 leading-5">
    <h3 class="card-title font-bold inline-block whitespace-nowrap leading-5"
        title="${item.title || "无标题"}">
        ${item.title || "无标题"}
    </h3>
</div>

<!-- 描述 -->
<p class="card-description text-xs text-slate-400 line-clamp-2 h-8 mb-1 leading-4">
    ${item.description || "无描述"}
</p>


<!-- 当前所属分类 + 右侧预览按钮 -->
<div class="card-category relative flex items-center gap-1 mb-1 pr-8">

    <!-- 当前所属分类 -->
    <span 
	data-role="category-path"
	class="text-xs text-sky-300 bg-sky-900/40 px-2 py-0 rounded">
        ${(item.category_path || "/default").split("/").filter(Boolean).join("/") || "未分类"}
    </span>

    <!-- 右侧预览图标按钮 -->
    <a href="https://karakeep.mcck.ccwu.cc/dashboard/preview/${item.karakeep_id}?section=cached"
       target="_blank"
       rel="noopener noreferrer"
       class="absolute right-0 top-1/2 -translate-y-1/2 flex items-center justify-center w-7 h-7 text-slate-400 hover:text-white transition-colors"
       title="打开缓存预览">

        <svg viewBox="0 0 24 24"
             width="18"
             height="18"
             fill="none"
             stroke="currentColor"
             stroke-width="2"
             stroke-linecap="round"
             stroke-linejoin="round">

            <!-- 左下方向向外展开 -->
            <path d="M4 20L11 13M4 20V15M4 20H9"/>

            <!-- 右上方向向外展开 -->
            <path d="M20 4L13 11M20 4V9M20 4H15"/>

        </svg>
    </a>

</div>



<div class="mt-auto relative flex items-center justify-between gap-2 pt-0 border-t border-slate-700/50">

    <!-- 左下角：链接官方域名 -->
    <a href="${item.url}"
       target="_blank"
       rel="noopener noreferrer"
       class="card-domain flex-1"
       title="${item.url}">
        ${hostname}
    </a>

			
    <!-- 右下角：三个点 -->
    <button type="button"
        class="card-more"
        title="更多操作">
    <svg viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="5" cy="12" r="1.8" fill="currentColor"/>
        <circle cx="12" cy="12" r="1.8" fill="currentColor"/>
        <circle cx="19" cy="12" r="1.8" fill="currentColor"/>
    </svg>
    </button>

<!-- 操作菜单 -->
<div class="card-action-menu hidden">

    <button type="button" data-action="edit">
        <span class="menu-icon">✏️</span>
        编辑
    </button>

    <button type="button" data-action="favorite">
        <span class="menu-icon">
            ${isFav ? "❤️" : "🤍"}
        </span>
        ${isFav ? "取消收藏" : "收藏"}
    </button>

    <button type="button" data-action="archive">
        <span class="menu-icon">
            ${isArchived ? ARCHIVE_SVG : UNARCHIVE_SVG}
        </span>
        ${isArchived ? "取消归档" : "归档"}
    </button>

    <div class="menu-divider"></div>

    <button type="button" data-action="copy">
        <span class="menu-icon">🔗</span>
        复制
    </button>

    <button type="button" data-action="move">
        <span class="menu-icon">${MOVE_SVG}</span>
        移动
    </button>

    <div class="menu-divider"></div>

    <button type="button" data-action="delete" class="menu-delete">
        <span class="menu-icon">${TRASH_SVG}</span>
        删除
    </button>

</div>
</div>



                            </div>
                        </div>
                    `;
      })
      .join("");

    // 应用列数、标题、描述和标签显示设置
    applyDisplaySettings();

    // 渲染分页
    renderPagination(AppState.page, totalPages);

    // 绑定卡片上的单条操作事件
    bindCardEvents();
  } catch (e) {
    // 如果已经切换了视图，或者当前请求已经过期，
    // 就不显示旧请求的错误
    if (BookmarkCache.makePageKey(AppState) !== requestKey || !isLatestListRequest(requestKey, requestVersion)) {
      return;
    }

    console.error("加载列表失败", e);

    cardsContainer.innerHTML = `<p class="text-red-400 col-span-full text-center py-8">加载失败：${e.message}</p>`;
  } finally {
    // ====================================================
    // 释放全局列表请求令牌
    // 无论请求成功、失败还是提前 return，都会执行
    // ====================================================

    if (requestToken) {
      BookmarkCache.endListRequest(requestToken);
    }
  }
}

// 图片加载失败处理：清空 D1 中仍然匹配的失效原图地址，并切换 Oracle 备份
async function handleBookmarkImageError(img) {
  if (!img) return;

  // Oracle 备份图片也加载失败时，直接隐藏图片，避免重复处理
  if (img.dataset.fallback === "1") {
    img.style.display = "none";
    return;
  }

  const bookmarkId = img.dataset.bookmarkId;
  const imgFileId = img.dataset.imgFileId || "";
  const hasExternalImage = img.dataset.hasExternalImage === "1";

  // 当前已经是 Oracle 备份图片时，失败后直接隐藏，不再重复请求
  if (!hasExternalImage) {
    img.style.display = "none";
    return;
  }

  // 防止同一张图片重复提交失败记录
  if (img.dataset.errorHandled === "1") return;
  img.dataset.errorHandled = "1";

  // 必须在切换 src 之前保存原始地址
  const failedImageUrl = img.getAttribute("src") || "";

  // 有原图地址时，通知后端将仍然匹配的 image_url 清空
  if (hasExternalImage && bookmarkId && failedImageUrl) {
    fetch("/api/bookmark/image-error", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        id: bookmarkId,
        image_url: failedImageUrl,
      }),
    })
      .then(async (res) => {
        const data = await res.json();

        if (!res.ok || !data.success) {
          throw new Error(data.error || "更新失效图片地址失败");
        }

        // 只有后端确实清空了匹配的 image_url，才同步更新本地缓存
        if (Number(data.affected) > 0) {
          BookmarkCache.updateBookmarkFields(bookmarkId, {
            image_url: null,
          });
        }
      })
      .catch((error) => {
        console.warn("清理失效图片地址失败：", error);
      });
  }

  // 不等待数据库请求，立即尝试加载 Oracle 备份图片
  if (imgFileId) {
    img.dataset.fallback = "1";
    img.src = `${ORACLE_DOMAIN}/image/${encodeURIComponent(imgFileId)}`;
  } else {
    img.style.display = "none";
  }
}

/* ============================================================
 * 分页渲染
 * ============================================================ */
function renderPagination(current, total) {
  if (total <= 1) {
    paginationBar.classList.add("hidden");
    return;
  }
  paginationBar.classList.remove("hidden");

  let html = `
                <button class="px-3 py-1.5 rounded-lg bg-slate-800 border border-slate-700 text-slate-400 hover:text-white hover:border-slate-500 transition-colors ${current <= 1 ? "opacity-50 cursor-not-allowed" : ""}" 
                    onclick="if(${current} > 1) window.gotoPage(${current - 1})" ${current <= 1 ? "disabled" : ""}>上一页</button>
            `;

  // 简单页码逻辑，最多显示 5 页
  let startPage = Math.max(1, current - 2);
  let endPage = Math.min(total, current + 2);

  if (startPage > 1) {
    html += `<button class="px-3 py-1.5 rounded-lg bg-slate-800 border border-slate-700 text-slate-400 hover:text-white" onclick="window.gotoPage(1)">1</button>`;
    if (startPage > 2) html += `<span class="text-slate-500">...</span>`;
  }

  for (let i = startPage; i <= endPage; i++) {
    html += `<button class="px-3 py-1.5 rounded-lg border transition-colors ${i === current ? "bg-blue-600 border-blue-600 text-white font-medium" : "bg-slate-800 border-slate-700 text-slate-400 hover:text-white hover:border-slate-500"}" onclick="window.gotoPage(${i})">${i}</button>`;
  }

  if (endPage < total) {
    if (endPage < total - 1) html += `<span class="text-slate-500">...</span>`;
    html += `<button class="px-3 py-1.5 rounded-lg bg-slate-800 border border-slate-700 text-slate-400 hover:text-white" onclick="window.gotoPage(${total})">${total}</button>`;
  }

  html += `
                <button class="px-3 py-1.5 rounded-lg bg-slate-800 border border-slate-700 text-slate-400 hover:text-white hover:border-slate-500 transition-colors ${current >= total ? "opacity-50 cursor-not-allowed" : ""}" 
                    onclick="if(${current} < ${total}) window.gotoPage(${current + 1})" ${current >= total ? "disabled" : ""}>下一页</button>
                <span class="text-slate-500 ml-2">共 ${total} 页</span>
            `;
  paginationBar.innerHTML = html;
}

window.gotoPage = function (page) {
  AppState.page = page;
  loadCards();
};

/* ============================================================
 * 批量操作与工具栏 (全选、批量移动/收藏/归档/删除)
 * ============================================================ */

const selectAllBtn = document.querySelector('.toolbar-btn[title="全选/反选"]');

// 记录鼠标是否停留在全选/反选按钮上
let isSelectAllBtnHovered = false;

// 全选 / 反选按钮逻辑
if (selectAllBtn) {
  // 鼠标进入按钮：显示当前操作模式
  selectAllBtn.addEventListener("mouseenter", () => {
    isSelectAllBtnHovered = true;
    updateBatchToolbar();
  });

  // 鼠标离开按钮：根据选中数量决定显示内容
  selectAllBtn.addEventListener("mouseleave", () => {
    isSelectAllBtnHovered = false;
    updateBatchToolbar();
  });

  selectAllBtn.onclick = () => {
    const checkboxes = document.querySelectorAll(".card-checkbox");

    // 根据当前按钮模式决定执行全选还是反选
    const isSelectAction = !AppState.isSelectAll;

    checkboxes.forEach((cb) => {
      const id = Number(cb.dataset.id);
      const card = cb.closest(".card");

      if (isSelectAction) {
        // 全选：不管之前的状态，全部勾选
        cb.checked = true;
      } else {
        // 反选：将每个复选框当前状态反转
        cb.checked = !cb.checked;
      }

      if (cb.checked) {
        AppState.selectedIds.add(id);
        card?.classList.add("border-blue-500");
      } else {
        AppState.selectedIds.delete(id);
        card?.classList.remove("border-blue-500");
      }
    });

    // 更新按钮操作模式
    AppState.isSelectAll = isSelectAction;

    updateBatchToolbar();
  };
}

// 监听单张卡片的复选框
cardsContainer.addEventListener("change", (e) => {
  if (e.target.classList.contains("card-checkbox")) {
    const id = Number(e.target.dataset.id);

    if (e.target.checked) {
      AppState.selectedIds.add(id);
      e.target.closest(".card").classList.add("border-blue-500");
    } else {
      AppState.selectedIds.delete(id);
      e.target.closest(".card").classList.remove("border-blue-500");
    }

    updateBatchToolbar();
  }
});

// 更新全选/反选按钮
function updateBatchToolbar() {
  const count = AppState.selectedIds.size;

  if (!selectAllBtn) return;

  // 当前按钮应该执行的操作模式
  const modeText = AppState.isSelectAll ? "反选" : "全选";

  // 鼠标停留按钮上，或者没有任何选中项时，显示操作模式
  // 鼠标离开按钮且存在选中项时，显示选中数量
  if (isSelectAllBtnHovered || count === 0) {
    selectAllBtn.innerHTML = `<span>${modeText}</span>`;
  } else {
    selectAllBtn.innerHTML = `<span>已选 ${count} 项</span>`;
  }

  // 保留原来的颜色变化逻辑
  if (count === 0) {
    selectAllBtn.classList.remove("bg-purple-600");
    selectAllBtn.classList.add("bg-slate-700");
  } else {
    selectAllBtn.classList.remove("bg-slate-700");
    selectAllBtn.classList.add("bg-purple-600");
  }
}

// 绑定批量操作按钮 (假设那个 "..." 按钮是批量操作下拉)
const moreBtn = document.querySelector('.toolbar-btn[title="批量操作"]');
if (moreBtn) {
  moreBtn.onclick = (e) => {
    e.stopPropagation();
    showBatchActionMenu(moreBtn);
  };
}

function showBatchActionMenu(anchor) {
  // 再次点击批量操作按钮：关闭菜单
  const existingMenu = document.getElementById("batchActionMenu");

  if (existingMenu) {
    existingMenu.remove();
    return;
  }

  const menu = document.createElement("div");
  menu.id = "batchActionMenu";
  menu.className = "absolute right-0 top-full mt-1 bg-slate-800 border border-slate-700 rounded-lg shadow-xl z-[9999] w-[127px] p-1";

  menu.innerHTML = `
        <button class="w-full text-left px-3 py-2 text-sm text-slate-200 hover:bg-slate-700 rounded" onclick="copySelectedLinks()">
            <span class="menu-icon">🔗</span>
            复制链接
        </button>

        <button class="w-full text-left px-3 py-2 text-sm text-slate-200 hover:bg-slate-700 rounded" onclick="batchAction('move')">
            <span class="menu-icon">${MOVE_SVG}</span>
            批量移动
        </button>

        <button class="w-full text-left px-3 py-2 text-sm text-slate-200 hover:bg-slate-700 rounded" onclick="batchAction('favorite', 1)">
            <span class="menu-icon">❤️</span>
            批量收藏
        </button>

        <button class="w-full text-left px-3 py-2 text-sm text-slate-200 hover:bg-slate-700 rounded" onclick="batchAction('favorite', 0)">
            <span class="menu-icon">🤍</span>
            取消收藏
        </button>

        <button class="w-full text-left px-3 py-2 text-sm text-slate-200 hover:bg-slate-700 rounded" onclick="batchAction('archive', 1)">
            <span class="menu-icon">${ARCHIVE_SVG}</span>
            批量归档
        </button>

        <button class="w-full text-left px-3 py-2 text-sm text-slate-200 hover:bg-slate-700 rounded" onclick="batchAction('archive', 0)">
            <span class="menu-icon">${UNARCHIVE_SVG}</span>
            取消归档
        </button>

        <div class="h-px bg-slate-700 my-1"></div>

        <button class="w-full text-left px-3 py-2 text-sm text-red-400 hover:bg-red-500/20 rounded" onclick="batchAction('delete')">
            <span class="menu-icon">${TRASH_SVG}</span>
            批量删除
        </button>
    `;

  anchor.parentElement.style.position = "relative";
  anchor.parentElement.appendChild(menu);
}

// ---------- 批量复制链接 ----------
window.copySelectedLinks = async function () {
  const ids = Array.from(AppState.selectedIds);

  if (ids.length === 0) {
    showActionToast("请先选择要复制的链接");
    return;
  }

  const links = ids.map((id) => AppState.listData.find((item) => Number(item.id) === Number(id))?.url).filter((url) => url);

  if (links.length === 0) {
    showActionToast("没有找到选中项的链接");
    return;
  }

  try {
    await navigator.clipboard.writeText(links.join("\n"));

    document.getElementById("batchActionMenu")?.remove();

    showActionToast(`已复制 ${links.length} 个链接`);
  } catch (e) {
    showActionToast("复制失败，请检查浏览器剪贴板权限");
  }
};

window.batchAction = async function (action, payloadVal) {
  document.getElementById("batchActionMenu")?.remove();

  const ids = Array.from(AppState.selectedIds);

  if (ids.length === 0) {
    return alert("请先勾选需要操作的卡片");
  }

  if (action === "delete") {
    if (!confirm(`确定要删除选中的 ${ids.length} 个链接吗？不可恢复！`)) {
      return;
    }
  }

  const payload = {};

  if (action === "favorite") {
    payload.is_favorite = payloadVal;
  }

  if (action === "archive") {
    payload.archived = payloadVal;
  }

  if (action === "move") {
    if (!window.CategoryExplorer) {
      return alert("分类组件未加载");
    }

    const targetCat = await window.CategoryExplorer.chooseMoveCategory();

    if (!targetCat) return;

    payload.target_category = targetCat;
  }

  // 移动之前，记录每条书签原来的分类路径
  const oldCategoryMap = new Map();

  if (action === "move") {
    for (const id of ids) {
      const item = BookmarkCache.records.get(String(id)) || AppState.listData.find((record) => String(record.id) === String(id));

      oldCategoryMap.set(String(id), item?.category_path || "");
    }
  }

  try {
    const res = await fetch("/api/bookmark/batch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids, action, payload }),
    });

    const result = await res.json();

    if (result.success) {
      // ---------- 批量收藏 / 取消收藏 ----------
      if (action === "favorite") {
        const isFavorite = Number(payload.is_favorite);

        // 更新所有书签的收藏状态
        for (const id of ids) {
          BookmarkCache.updateBookmarkFavorite(id, isFavorite);
        }

        // 收藏页成员可能发生变化
        BookmarkCache.invalidateScopes(["fav"]);
      }

      // ---------- 批量归档 / 取消归档 ----------
      else if (action === "archive") {
        const status = payload.archived ? "archived" : "active";

        // 更新所有书签的归档状态
        for (const id of ids) {
          BookmarkCache.updateBookmarkStatus(id, status);
        }

        // 主页和归档页成员发生变化
        BookmarkCache.invalidateScopes(["home", "archive"]);
      }

      // ---------- 批量移动书签 ----------
      else if (action === "move") {
        const failedCount = Number(result.failed_count || 0);

        if (failedCount === 0) {
          // 全部移动成功，更新共享记录
          for (const id of ids) {
            BookmarkCache.updateBookmarkCategory(id, payload.target_category);
          }

          // 收集所有受到影响的源分类和目标分类
          const affectedPaths = new Set();

          for (const oldPath of oldCategoryMap.values()) {
            if (oldPath) {
              affectedPaths.add(oldPath);
            }
          }

          affectedPaths.add(payload.target_category);

          // 只让受到影响的分类分页缓存失效
          BookmarkCache.invalidateCategoryPaths(Array.from(affectedPaths));
        } else {
          // 部分移动失败时，后端没有提供具体成功的书签 ID，
          // 无法准确判断哪些书签已经移动成功。
          // 因此失效所有分页缓存，避免其他分页继续使用旧数据。
          BookmarkCache.invalidateAllPages();
        }
      }

      // ---------- 删除书签 ----------
      else if (action === "delete") {
        // 根据删除前的书签信息，精准失效相关缓存
        // 批量删除只统一处理一次
        BookmarkCache.invalidateDeletedBookmark(ids);
      }

      // ---------- 其他操作 ----------
      else {
        BookmarkCache.invalidateAllPages();
      }
      // ---------- 同步后端数据版本号 ----------
      // 必须在本地缓存更新完成后执行
      handleWriteDataVersion(result.dataVersion);

      // ---------- 操作成功提示 ----------
      if (action === "move") {
        showActionToast(`移动完成：成功移动 ${result.success_count} 条，失败 ${result.failed_count} 条`);
      } else {
        alert(`操作成功，影响了 ${result.affected} 条数据`);
      }

      // 重新绘制当前列表，优先读取缓存
      loadCards();
    } else {
      alert("操作失败：" + result.error);
    }
  } catch (e) {
    console.error(e);
    alert("网络错误");
  }
};

/* ============================================================
 * 书签编辑面板
 * ============================================================ */

const bookmarkEditModal = document.getElementById("bookmarkEditModal");

const editBookmarkUrl = document.getElementById("editBookmarkUrl");
const editBookmarkTitle = document.getElementById("editBookmarkTitle");
const editBookmarkDescription = document.getElementById("editBookmarkDescription");
const editBookmarkTags = document.getElementById("editBookmarkTags");
const editBookmarkNotes = document.getElementById("editBookmarkNotes");
const editBookmarkSummary = document.getElementById("editBookmarkSummary");

const bookmarkEditSave = document.getElementById("bookmarkEditSave");

let editingBookmarkId = null;

// 打开编辑面板
function openBookmarkEdit(item) {
  editingBookmarkId = Number(item.id);

  editBookmarkUrl.value = item.url || "";
  editBookmarkTitle.value = item.title || "";
  editBookmarkDescription.value = item.description || "";

  // 将标签数组转换成输入框文字
  editBookmarkTags.value = getItemTags(item).join(", ");

  editBookmarkNotes.value = item.notes || "";
  editBookmarkSummary.value = item.summary || "";

  bookmarkEditSave.disabled = false;
  bookmarkEditSave.textContent = "保存更改";

  bookmarkEditModal.classList.remove("hidden");

  // 自动聚焦 URL
  editBookmarkUrl.focus();
}

// 关闭编辑面板
function closeBookmarkEdit() {
  bookmarkEditModal.classList.add("hidden");

  editingBookmarkId = null;

  bookmarkEditSave.disabled = false;
  bookmarkEditSave.textContent = "保存更改";
}

// 标签输入文字转换成数组
function parseBookmarkTags(value) {
  return [
    ...new Set(
      value
        .split(/[,，]/)
        .map((tag) => tag.trim())
        .filter(Boolean),
    ),
  ];
}

// 保存书签编辑内容
async function saveBookmarkEdit() {
  if (!editingBookmarkId) return;

  const url = editBookmarkUrl.value.trim();

  if (!url) {
    alert("URL 不能为空");
    editBookmarkUrl.focus();
    return;
  }

  // 六个字段一次性提交
  const payload = {
    id: editingBookmarkId,
    url,
    title: editBookmarkTitle.value.trim(),
    description: editBookmarkDescription.value,
    tags: parseBookmarkTags(editBookmarkTags.value),
    notes: editBookmarkNotes.value,
    summary: editBookmarkSummary.value,
  };

  bookmarkEditSave.disabled = true;
  bookmarkEditSave.textContent = "正在保存...";

  try {
    const res = await fetch("/api/bookmark/update", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });

    const result = await res.json();

    if (!res.ok || !result.success) {
      throw new Error(result.error || "编辑失败");
    }

    // ---------- 更新书签共享缓存 ----------
    if (result.data) {
      // 更新共享记录，并登记本地修改版本
      const updated = BookmarkCache.updateBookmarkFields(result.data.id, result.data);

      // 编辑字段可能影响关键词搜索结果
      BookmarkCache.invalidateKeywordPages();

      // 如果共享记录不存在，采用保守处理
      if (!updated) {
        BookmarkCache.invalidateAllPages();
      }
    } else {
      // 后端没有返回完整记录
      BookmarkCache.invalidateAllPages();
    }

    // ---------- 同步后端数据版本号 ----------
    // 必须在本地缓存更新完成后执行
    handleWriteDataVersion(result.dataVersion);

    closeBookmarkEdit();

    // 刷新当前列表，优先读取有效缓存
    await loadCards();
  } catch (e) {
    console.error("保存书签失败：", e);

    alert(e.message || "保存失败，请稍后重试");

    bookmarkEditSave.disabled = false;
    bookmarkEditSave.textContent = "保存更改";
  }
}

// 统一处理编辑书签的退出确认
function confirmCloseBookmarkEdit() {
  const confirmed = confirm("确定要退出编辑吗？\n\n尚未保存的修改将会丢失。");

  if (!confirmed) return;

  closeBookmarkEdit();
}

// 绑定右上角关闭按钮
document.getElementById("bookmarkEditClose").addEventListener("click", confirmCloseBookmarkEdit);

// 绑定底部取消按钮
document.getElementById("bookmarkEditCancel").addEventListener("click", confirmCloseBookmarkEdit);

// 点击保存
bookmarkEditSave.addEventListener("click", saveBookmarkEdit);

// 按 ESC 关闭
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !bookmarkEditModal.classList.contains("hidden")) {
    confirmCloseBookmarkEdit();
  }
});

/* ============================================================
 * 卡片操作菜单：全局互斥管理
 * ============================================================ */

// 关闭所有已经展开的卡片菜单
function closeAllCardMenus() {
  document.querySelectorAll(".card-action-menu").forEach((menu) => {
    menu.classList.add("hidden");

    const card = menu.closest(".card");

    if (card) {
      card.classList.remove("menu-open");
    }
  });
}

// 捕获阶段监听全局点击
document.addEventListener(
  "click",
  (e) => {
    if (!(e.target instanceof Element)) return;

    // 点击卡片右下角的三个点：
    // 保留按钮自身的展开/折叠逻辑
    if (e.target.closest(".card-more")) {
      return;
    }

    // 点击卡片菜单内部：
    // 保留菜单自身的操作逻辑
    if (e.target.closest(".card-action-menu")) {
      return;
    }

    // 点击其他任何位置：
    // 关闭所有卡片菜单
    closeAllCardMenus();
  },
  true,
);

/* ============================================================
 * 单卡片操作绑定 (收藏、归档、移动、编辑、删除)
 * ============================================================ */

function bindCardEvents() {
  document.querySelectorAll(".card").forEach((cardEl) => {
    const id = Number(cardEl.dataset.id);

    // 获取当前卡片对应的数据
    const item = AppState.listData.find((x) => Number(x.id) === id);

    if (!item) return;

    const moreBtn = cardEl.querySelector(".card-more");
    const menu = cardEl.querySelector(".card-action-menu");

    // 点击三个点：展开或收起菜单
    moreBtn?.addEventListener("click", (e) => {
      e.stopPropagation();

      // 先关闭其他卡片的菜单
      document.querySelectorAll(".card.menu-open").forEach((card) => {
        if (card !== cardEl) {
          card.classList.remove("menu-open");
          card.querySelector(".card-action-menu")?.classList.add("hidden");
        }
      });

      // 切换当前菜单
      const isHidden = menu.classList.contains("hidden");

      menu.classList.toggle("hidden");
      cardEl.classList.toggle("menu-open", isHidden);
    });

    // 菜单操作
    menu?.addEventListener("click", async (e) => {
      e.stopPropagation();

      const actionBtn = e.target.closest("[data-action]");
      if (!actionBtn) return;

      const action = actionBtn.dataset.action;

      // 关闭菜单
      menu.classList.add("hidden");
      cardEl.classList.remove("menu-open");

      // 编辑
      if (action === "edit") {
        openBookmarkEdit(item);
      }

      // 收藏 / 取消收藏
      else if (action === "favorite") {
        const isFav = item.is_favorite === 1 ? 0 : 1;

        await singleAction(id, "favorite", {
          is_favorite: isFav,
        });
      }

      // 归档 / 取消归档
      else if (action === "archive") {
        const isArchived = item.status === "archived" ? 0 : 1;

        await singleAction(id, "archive", {
          archived: isArchived,
        });
      }

      // 复制链接
      else if (action === "copy") {
        try {
          await navigator.clipboard.writeText(item.url);
          showActionToast("链接已复制");
        } catch (e) {
          showActionToast("复制失败，请检查浏览器剪贴板权限");
        }
      } else if (action === "move") {
        if (!window.CategoryExplorer) {
          return alert("分类组件未加载");
        }

        const targetCat = await window.CategoryExplorer.chooseMoveCategory();

        if (!targetCat) return;

        await singleAction(id, "move", {
          target_category: targetCat,
        });
      }

      // 删除
      else if (action === "delete") {
        if (confirm("确定删除此链接吗？")) {
          await singleAction(id, "delete");
        }
      }
    });
  });
}

// 点击页面其他位置，关闭卡片操作菜单
document.addEventListener("click", () => {
  document.querySelectorAll(".card.menu-open").forEach((card) => {
    card.classList.remove("menu-open");
    card.querySelector(".card-action-menu")?.classList.add("hidden");
  });
});

async function singleAction(id, action, payload = {}) {
  try {
    const res = await fetch("/api/bookmark/batch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids: [id], action, payload }),
    });

    const result = await res.json();

    if (result.success) {
      // ---------- 收藏 / 取消收藏 ----------
      if (action === "favorite") {
        const isFavorite = Number(payload.is_favorite);

        // 更新共享书签记录
        BookmarkCache.updateBookmarkFavorite(id, isFavorite);
        BookmarkCache.invalidateScopes(["fav"]);
      }

      // ---------- 归档 / 取消归档 ----------
      else if (action === "archive") {
        const status = payload.archived ? "archived" : "active";

        // 更新共享书签记录
        BookmarkCache.updateBookmarkStatus(id, status);

        // 归档状态会改变主页和归档页的成员
        BookmarkCache.invalidateScopes(["home", "archive"]);
      }

      // ---------- 移动书签 ----------
      else if (action === "move") {
        const targetCategory = payload.target_category;

        // 在更新之前，先取得书签原来的分类
        const cachedItem = BookmarkCache.records.get(String(id)) || AppState.listData.find((item) => String(item.id) === String(id));

        const sourceCategory = cachedItem?.category_path;

        // 更新共享书签记录
        BookmarkCache.updateBookmarkCategory(id, targetCategory);

        // 只让源分类和目标分类的缓存失效
        const affectedPaths = [sourceCategory, targetCategory].filter(Boolean);

        if (affectedPaths.length > 0) {
          BookmarkCache.invalidateCategoryPaths(affectedPaths);
        } else {
          // 无法确定源分类时，采用保守处理
          BookmarkCache.invalidateCategoryPages();
        }
      }

      // ---------- 删除书签 ----------
      else if (action === "delete") {
        // 精准失效该书签所属范围的缓存
        BookmarkCache.invalidateDeletedBookmark(id);
      }

      // 其他操作暂时采用保守处理
      else {
        BookmarkCache.invalidateAllPages();
      }
      // ---------- 同步后端数据版本号 ----------
      // 必须在本地缓存更新完成后执行
      handleWriteDataVersion(result.dataVersion);

      // 重新绘制当前列表，优先读取缓存
      loadCards();
    } else {
      alert("操作失败：" + result.error);
    }
  } catch (e) {
    console.error(e);
    alert("网络错误");
  }
}

/* ============================================================
 * 搜索功能：手动点击搜索按钮触发
 * ============================================================ */

const searchBtn = document.getElementById("searchBtn");

if (searchBtn) {
  searchBtn.onclick = () => {
    AppState.keyword = searchInput.value.trim();
    AppState.page = 1;
    loadCards();
  };
}

// 按 Enter 键也可以触发搜索
searchInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    searchBtn?.click();
  }
});

// 重置搜索
const resetBtn = document.getElementById("resetSearchBtn");

if (resetBtn) {
  resetBtn.addEventListener("click", () => {
    // 搜索框、搜索状态和页码都没有变化时，不重复加载
    if (!searchInput.value && !AppState.keyword && AppState.page === 1) {
      return;
    }

    searchInput.value = "";
    AppState.keyword = "";
    AppState.page = 1;

    loadCards();
  });
}

// 刷新当前页：请求完成前禁止重复点击
const refreshCurrentPageBtn = document.getElementById("refreshCurrentPageBtn");

if (refreshCurrentPageBtn) {
  let isRefreshing = false;

  refreshCurrentPageBtn.addEventListener("click", async () => {
    // 正在刷新时，直接阻止重复请求
    if (isRefreshing) return;

    isRefreshing = true;

    // 禁用按钮，防止再次点击
    refreshCurrentPageBtn.disabled = true;
    refreshCurrentPageBtn.style.opacity = "0.4";
    refreshCurrentPageBtn.style.cursor = "not-allowed";

    try {
      await loadCards({ forceRefresh: true });
    } finally {
      // 无论成功还是失败，都恢复按钮
      isRefreshing = false;

      refreshCurrentPageBtn.disabled = false;
      refreshCurrentPageBtn.style.opacity = "";
      refreshCurrentPageBtn.style.cursor = "";
    }
  });
}

/* ============================================================
 * 更多应用菜单：展开 / 收起
 * ============================================================ */

const appMenuBtn = document.getElementById("appMenuBtn");
const appMenuDropdown = document.getElementById("appMenuDropdown");
const appMenuWrap = document.getElementById("appMenuWrap");

if (appMenuBtn && appMenuDropdown && appMenuWrap) {
  // 统一关闭更多应用菜单
  window.closeAppMenu = function () {
    appMenuDropdown.classList.add("hidden");
    appMenuBtn.setAttribute("aria-expanded", "false");
  };

  // 点击按钮：切换菜单显示状态
  appMenuBtn.addEventListener("click", (e) => {
    e.stopPropagation();

    const shouldOpen = appMenuDropdown.classList.contains("hidden");

    if (shouldOpen) {
      appMenuDropdown.classList.remove("hidden");
      appMenuBtn.setAttribute("aria-expanded", "true");
    } else {
      window.closeAppMenu();
    }
  });

  // 点击菜单内部：不关闭菜单
  appMenuDropdown.addEventListener("click", (e) => {
    e.stopPropagation();
  });

  // 点击页面其他位置：关闭菜单
  document.addEventListener(
    "click",
    (e) => {
      if (!appMenuWrap.contains(e.target)) {
        window.closeAppMenu();
      }
    },
    true,
  );

  // 按 ESC：关闭菜单
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      window.closeAppMenu();
    }
  });
}

/* ============================================================
 * 联动 CategoryExplorer (第 3 批的组件)
 * ============================================================ */
// 切换顶部的 Scope (主页/收藏/归档/分类)
window.onScopeChanged = (scope) => {
  AppState.scope = scope;
  AppState.page = 1;
  if (scope !== "category") {
    AppState.category = "";
  }

  // 🌟 更新 Tab 的样式：文字高亮 + 下划线
  document.querySelectorAll(".scope-tab").forEach((b) => {
    const isActive = b.dataset.scope === scope;
    b.classList.toggle("text-blue-500", isActive);
    b.classList.toggle("border-blue-500", isActive);
    b.classList.toggle("text-slate-400", !isActive);
    b.classList.toggle("border-transparent", !isActive);
  });

  loadCards();
};

// 点击左侧分类树
window.onCategorySelected = (path) => {
  AppState.scope = "category";
  AppState.category = path;
  AppState.page = 1;

  // 🌟 因为去掉了分类 Tab，点击分类树时，让所有顶部 Tab 都失去高亮
  document.querySelectorAll(".scope-tab").forEach((b) => {
    b.classList.remove("text-blue-500", "border-blue-500");
    b.classList.add("text-slate-400", "border-transparent");
  });

  loadCards();
};

// ============================================================
// 更新当前页面中所有卡片的分类文字
// 不重新生成卡片 DOM，只修改分类标签的文字
// ============================================================

function updateVisibleCategoryLabels() {
  cardsContainer.querySelectorAll(".card[data-id]").forEach((card) => {
    const id = String(card.dataset.id);

    // 从共享书签缓存中取得最新数据
    const item = BookmarkCache.records.get(id);

    // 找到当前卡片的分类文字
    const label = card.querySelector('[data-role="category-path"]');

    if (!item || !label) return;

    const path = item.category_path || "/default";

    label.textContent = path.split("/").filter(Boolean).join("/") || "未分类";
  });
}

// ============================================================
// 统一处理分类重命名和移动后的书签路径变化
// ============================================================

function handleCategoryPathChanged(oldPath, newPath) {
  if (!oldPath || !newPath || oldPath === newPath) return;

  // 1. 更新共享书签缓存及分类分页缓存
  BookmarkCache.updateCategoryTree(oldPath, newPath);

  // 2. 如果当前正在浏览被修改的分类或其后代，
  //    同步更新当前分类路径
  if (AppState.scope === "category" && (AppState.category === oldPath || AppState.category.startsWith(oldPath + "/"))) {
    AppState.category = newPath + AppState.category.slice(oldPath.length);
  }

  // 3. 直接更新当前页面卡片的分类文字
  updateVisibleCategoryLabels();
}

// 分类重命名成功回调
window.onCategoryRenamed = (result) => {
  const oldPath = result?.old_path;
  const newPath = result?.new_path;

  if (!oldPath || !newPath) return;

  // 统一处理书签缓存和当前页面
  handleCategoryPathChanged(oldPath, newPath);
};

// 分类移动成功回调
window.onCategoryMoved = function (data) {
  const oldPath = data?.old_path;
  const newPath = data?.new_path;

  if (!oldPath || !newPath) return;

  // 统一处理书签缓存和当前页面
  handleCategoryPathChanged(oldPath, newPath);
};

// 分类删除成功后的统一处理
window.onCategoryDeleted = (result) => {
  const deletedPath = result?.path;

  if (!deletedPath) {
    console.warn("分类删除接口没有返回 path");
    return;
  }

  // 判断某个路径是否属于被删除分类或其子分类
  const isInsideDeletedTree = (currentPath) => {
    if (!currentPath) return false;

    return currentPath === deletedPath || currentPath.startsWith(deletedPath + "/");
  };

  // 1. 清理共享书签缓存，并根据后端统计结果精准失效分页
  const deletedIds = BookmarkCache.removeCategoryTree(deletedPath, result);

  // 2. 同步清理当前页面的数据
  AppState.listData = AppState.listData.filter((item) => !deletedIds.has(String(item.id)));

  // 3. 从当前页面 DOM 中移除对应卡片
  cardsContainer.querySelectorAll(".card[data-id]").forEach((card) => {
    if (deletedIds.has(String(card.dataset.id))) {
      card.remove();
    }
  });

  // 4. 判断当前浏览的分类是否被删除
  const currentCategoryDeleted = AppState.scope === "category" && isInsideDeletedTree(AppState.category);

  if (currentCategoryDeleted) {
    // 静默切换到主页，避免触发 onScopeChanged
    window.CategoryExplorer.setScope("home", {
      silent: true,
    });

    AppState.scope = "home";
    AppState.category = "";
    AppState.page = 1;
  }

  // 5. 保存区选中的分类被删除，为默认分类
  const pickerPath = window.CategoryExplorer?.getPickerPath();

  if (pickerPath && isInsideDeletedTree(pickerPath)) {
    window.CategoryExplorer.setPickerPath("/default");
  }

  // 6. 分类资源管理器自身的当前路径被删除，为默认分类
  const currentPath = window.CategoryExplorer?.getCurrentPath();

  if (currentPath && isInsideDeletedTree(currentPath)) {
    window.CategoryExplorer.setCurrentPath("/default");
  }

  // 7. 根据当前浏览范围，判断是否需要重新加载列表

  const deletedHome = Number(result?.deleted_home) || 0;
  const deletedArchive = Number(result?.deleted_archive) || 0;
  const deletedFavorites = Number(result?.deleted_favorites) || 0;

  // 当前列表是否受到删除操作影响
  let currentListAffected = false;

  if (AppState.scope === "home") {
    currentListAffected = deletedHome > 0;
  } else if (AppState.scope === "fav") {
    currentListAffected = deletedFavorites > 0;
  } else if (AppState.scope === "archive") {
    currentListAffected = deletedArchive > 0;
  } else if (AppState.scope === "category") {
    // 当前分类不在被删除的分类树中时，不受影响
    currentListAffected = currentCategoryDeleted;
  }

  // 当前分类被删除，需要切换到主页并重新加载
  // 其他情况下，只有当前浏览范围确实受到影响才重新加载
  if (currentCategoryDeleted || currentListAffected) {
    loadCards();
  }
};

/* ============================================================
 * 批量保存链接
 * 1. 批量检查 D1 重复链接
 * 2. 最多 3 个链接同时提交 Karakeep
 * 3. 最多 3 个链接同时检查抓取状态
 * 4. Oracle 图片转存最多 3 个并发
 * 5. 每个链接完成后立即写入 D1
 * 6. 全部完成后只刷新一次列表
 * ============================================================ */

// ---------- 并发限制工具 ----------
function createSemaphore(limit) {
  let active = 0;
  const waiting = [];

  return async function run(task) {
    if (active >= limit) {
      await new Promise((resolve) => waiting.push(resolve));
    }

    active++;

    try {
      return await task();
    } finally {
      active--;

      const next = waiting.shift();

      if (next) next();
    }
  };
}

// Oracle 图片转存最多 3 个并发
const withOracleImageLimit = createSemaphore(3);

// ============================================================
// 超时任务管理
// 1. 保存超时任务及 Karakeep bookmarkId
// 2. 使用 localStorage，刷新页面后仍然保留
// 3. 手动重新检查时只请求一次 /api/check-status
// ============================================================

const TIMEOUT_STORAGE_KEY = "linkmind_timeout_tasks";

// 读取之前保存的超时任务
function getTimeoutTasks() {
  try {
    const data = JSON.parse(localStorage.getItem(TIMEOUT_STORAGE_KEY) || "[]");

    return Array.isArray(data) ? data : [];
  } catch (e) {
    return [];
  }
}

let timeoutTasks = getTimeoutTasks().map((task) => ({
  ...task,
  checking: false,
}));

// 保存超时任务
function saveTimeoutTasks() {
  localStorage.setItem(TIMEOUT_STORAGE_KEY, JSON.stringify(timeoutTasks));
}

// 创建超时任务显示区域
const timeoutRetryPanel = document.createElement("div");

timeoutRetryPanel.id = "timeoutRetryPanel";
timeoutRetryPanel.className = "hidden mt-3 p-3 rounded-lg border border-amber-500/30 bg-amber-500/5";

timeoutRetryPanel.innerHTML = `
    <div class="text-sm font-semibold text-amber-400 mb-2">
        抓取超时的链接
    </div>

    <div id="timeoutRetryList" class="space-y-2"></div>
`;

// 放在保存状态文字的下方
statusText.insertAdjacentElement("afterend", timeoutRetryPanel);

// 渲染超时任务
function renderTimeoutTasks() {
  const list = document.getElementById("timeoutRetryList");

  list.innerHTML = "";

  if (timeoutTasks.length === 0) {
    timeoutRetryPanel.classList.add("hidden");
    return;
  }

  timeoutRetryPanel.classList.remove("hidden");

  timeoutTasks.forEach((task) => {
    const item = document.createElement("div");

    item.className = "flex items-center justify-between gap-3 p-2 rounded bg-slate-800/70";

    const info = document.createElement("div");
    info.className = "min-w-0 flex-1";

    const url = document.createElement("div");
    url.className = "text-xs text-slate-300 break-all";
    url.textContent = task.url;

    const state = document.createElement("div");
    state.className = "text-xs text-amber-400 mt-1";
    state.textContent = task.checking ? "正在检查..." : "抓取超时，等待手动重新检查";

    info.appendChild(url);
    info.appendChild(state);

    const button = document.createElement("button");

    button.type = "button";
    button.dataset.bookmarkId = task.bookmarkId;
    button.className = "shrink-0 px-3 py-1.5 text-xs rounded bg-blue-600 hover:bg-blue-500 text-white disabled:opacity-50";

    button.textContent = task.checking ? "检查中..." : "重新检查";

    button.disabled = !!task.checking;

    item.appendChild(info);
    item.appendChild(button);

    list.appendChild(item);
  });
}

// 添加超时任务
function addTimeoutTask(bookmarkId, targetUrl, categoryPath) {
  const id = String(bookmarkId);

  // 防止重复记录同一个任务
  const exists = timeoutTasks.some((item) => String(item.bookmarkId) === id);

  if (exists) return;

  timeoutTasks.push({
    bookmarkId: id,
    url: targetUrl,
    categoryPath,
    checking: false,
    createdAt: Date.now(),
  });

  saveTimeoutTasks();
  renderTimeoutTasks();
}

// 页面初始化时显示之前的超时任务
renderTimeoutTasks();

// ============================================================
// 抓取成功后：转存图片并写入 D1
// 初次保存和手动重新检查共用
// ============================================================

// ============================================================
// 新增书签后：更新主页和目标分类的第一页缓存
// ============================================================

function cacheNewBookmark(record, invalidateKeywordCache = true) {
  // 先检查新增记录是否合法
  if (!record || !record.id) return;

  // 统一登记本地新增书签，只增加一次本地修改版本
  const sharedRecord = BookmarkCache.registerLocalBookmark(record);

  if (!sharedRecord) return;

  // ---------- 0. 按需让关键词搜索缓存失效 ----------
  if (invalidateKeywordCache) {
    BookmarkCache.invalidateKeywordPages();
  }

  const pageSize = Number(AppState.pageSize) || 20;

  // ---------- 1. 更新主页第一页缓存 ----------
  if (sharedRecord.status !== "archived") {
    const homeState = {
      scope: "home",
      category: "",
      keyword: "",
      page: 1,
      pageSize,
    };

    const homeResult = BookmarkCache.prependToFirstPage(homeState, [sharedRecord], true);

    // 如果主页第一页没有可用缓存，
    // 也要让第二页及以后的缓存失效
    if (!homeResult.updated) {
      BookmarkCache.invalidatePagesAfterFirst(homeState);
    }

    // 其他分页数量的主页缓存全部失效
    BookmarkCache.invalidateOtherPageSizes(homeState);
  }

  // ---------- 2. 更新目标分类第一页缓存 ----------
  const categoryPath = sharedRecord.category_path;

  if (categoryPath) {
    const categoryState = {
      scope: "category",
      category: categoryPath,
      keyword: "",
      page: 1,
      pageSize,
    };

    const categoryResult = BookmarkCache.prependToFirstPage(categoryState, [sharedRecord], true);

    // 如果目标分类第一页没有可用缓存，
    // 也要让第二页及以后的缓存失效
    if (!categoryResult.updated) {
      BookmarkCache.invalidatePagesAfterFirst(categoryState);
    }

    // 其他分页数量的目标分类缓存全部失效
    BookmarkCache.invalidateOtherPageSizes(categoryState);
  }
}

// ============================================================
// 批量保存专用：创建数据版本号上下文
// ============================================================

async function createBatchDataVersionContext() {
  const context = {
    startVersion: null,
    insertedVersions: [],
    uncertain: false,
    safe: false,
  };

  try {
    // 批量开始前，获取服务器当前版本号
    const response = await fetch("/api/data-version", {
      cache: "no-store",
    });

    if (!response.ok) {
      throw new Error(`获取批量保存初始版本号失败，HTTP ${response.status}`);
    }

    const result = await response.json();
    const serverVersion = Number(result?.version);

    if (!result?.success || !Number.isSafeInteger(serverVersion) || serverVersion < 0) {
      throw new Error("批量保存初始版本号无效");
    }

    const localVersion = BookmarkCache.getPersistedDataVersion();

    // 记录服务器起始版本
    context.startVersion = serverVersion;

    // 让之前尚未完成的版本校验请求失效
    dataVersionCheckGeneration++;
    dataVersionCheckPromise = null;

    highestWriteDataVersion = serverVersion;

    // 本地版本与服务器版本不一致
    // 说明当前缓存基线不可靠
    if (localVersion !== serverVersion) {
      BookmarkCache.invalidateAllPages();

      verifiedDataVersion = null;

      return context;
    }

    // 只有本地与服务器版本一致，
    // 才允许启用批量缓存保留机制
    context.safe = true;

    // 标记批量保存正在执行
    activeBatchDataVersionContext = context;

    verifiedDataVersion = serverVersion;

    return context;
  } catch (error) {
    console.error("建立批量保存版本号基线失败：", error);

    BookmarkCache.invalidateAllPages();

    verifiedDataVersion = null;

    dataVersionCheckGeneration++;
    dataVersionCheckPromise = null;

    return context;
  }
}

// ============================================================
// 批量保存专用：统一校验版本号
// ============================================================

async function finalizeBatchDataVersion(context) {
  if (!context) return false;

  try {
    // 基线不可靠，不能保留原缓存
    if (!context.safe || context.startVersion === null || context.uncertain) {
      throw new Error("批量保存版本号无法可靠确认");
    }

    // 按版本号从小到大排序
    const versions = [...context.insertedVersions].sort((a, b) => a - b);

    // 检查本批次版本号是否连续
    for (let i = 0; i < versions.length; i++) {
      const expectedVersion = context.startVersion + i + 1;

      if (versions[i] !== expectedVersion) {
        throw new Error(`批量保存版本号不连续：期望 ${expectedVersion}，实际 ${versions[i]}`);
      }
    }

    // 本批次理论上应该达到的最终版本号
    const expectedEndVersion = context.startVersion + versions.length;

    // 再次读取服务器当前版本号
    const response = await fetch("/api/data-version", {
      cache: "no-store",
    });

    if (!response.ok) {
      throw new Error(`获取批量保存最终版本号失败，HTTP ${response.status}`);
    }

    const result = await response.json();
    const serverVersion = Number(result?.version);

    if (!result?.success || !Number.isSafeInteger(serverVersion) || serverVersion < 0) {
      throw new Error("批量保存最终版本号无效");
    }

    // 服务器最终版本必须恰好等于本批次预期版本
    // 如果更大，说明可能存在其他来源的写入
    // 如果更小，说明本批次版本记录存在异常
    if (serverVersion !== expectedEndVersion) {
      throw new Error(`批量保存最终版本不一致：期望 ${expectedEndVersion}，实际 ${serverVersion}`);
    }

    // 再次确认本地版本没有被其他操作改变
    const localVersion = BookmarkCache.getPersistedDataVersion();

    if (localVersion !== context.startVersion) {
      throw new Error("批量保存期间本地版本基线发生变化");
    }

    // 所有校验通过：
    // 只更新版本号，不清除现有缓存
    BookmarkCache.setPersistedDataVersion(serverVersion);

    verifiedDataVersion = serverVersion;
    highestWriteDataVersion = serverVersion;

    dataVersionCheckGeneration++;
    dataVersionCheckPromise = null;

    return true;
  } catch (error) {
    console.warn("批量保存版本号统一校验未通过，执行原有缓存失效机制：", error);

    BookmarkCache.invalidateAllPages();

    verifiedDataVersion = null;

    dataVersionCheckGeneration++;
    dataVersionCheckPromise = null;

    return false;
  } finally {
    // 批量保存结束，无论成功还是失败，
    // 都解除批量保存活动状态
    if (activeBatchDataVersionContext === context) {
      activeBatchDataVersionContext = null;
    }
  }
}

async function saveCrawledBookmark(checkData, categoryPath, invalidateKeywordCache = true, batchVersionContext = null) {
  const { url: finalUrl, title, description, imageUrl, karakeepLocalImage, karakeepId } = checkData.data;

  let imgFileId = "";

  // Oracle 图片转存，最多 3 个并发
  if (karakeepLocalImage) {
    try {
      await withOracleImageLimit(async () => {
        const proxyRes = await fetch(`${ORACLE_DOMAIN}/proxy-image?url=${encodeURIComponent(karakeepLocalImage)}`);

        if (!proxyRes.ok) {
          return;
        }

        const proxyData = await proxyRes.json();

        if (proxyData.success) {
          imgFileId = proxyData.file_id || "";
        }
      });
    } catch (e) {
      console.error("封面图转存失败：", finalUrl, e);
    }
  }

  // 写入 D1
  let storeRes;

  try {
    storeRes = await fetch("/api/store", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        url: finalUrl,
        title,
        description,
        imageUrl,
        imgFileId,
        karakeepId,
        category_path: categoryPath,
      }),
    });
  } catch (e) {
    // 请求发生网络异常时，无法确定后端是否已经完成写入
    // 批量保存必须标记为不确定，结束后执行缓存失效
    if (batchVersionContext) {
      batchVersionContext.uncertain = true;
    }

    throw e;
  }

  let storeData = {};

  try {
    storeData = await storeRes.json();
  } catch (e) {
    // 后端可能已经写入，但响应数据无法解析
    if (batchVersionContext) {
      batchVersionContext.uncertain = true;
    }

    throw new Error("数据库写入接口返回的数据格式错误");
  }

  if (!storeRes.ok || !storeData.success) {
    // 无法确认本次请求是否产生了数据库写入
    if (batchVersionContext) {
      batchVersionContext.uncertain = true;
    }

    throw new Error(storeData.error || `写入数据库失败，HTTP ${storeRes.status}`);
  }

  // ---------- 新增书签后更新缓存 ----------
  if (!storeData.duplicate && storeData.record) {
    cacheNewBookmark(storeData.record, invalidateKeywordCache);
  } else if (!storeData.duplicate && !storeData.record) {
    // 兼容后端尚未返回完整记录的情况：
    // 无法精确插入缓存时，失效相关缓存，避免读取旧数据
    BookmarkCache.invalidateScopes(["home"]);
    BookmarkCache.invalidateCategoryPaths([categoryPath]);

    // 批量保存无法确认这条新增记录的完整状态
    if (batchVersionContext) {
      batchVersionContext.uncertain = true;
    }

    // 按需失效关键词搜索缓存
    if (invalidateKeywordCache) {
      BookmarkCache.invalidateKeywordPages();
    }
  }

  // ---------- 同步后端数据版本号 ----------
  // 普通保存：继续使用原来的版本号处理机制
  // 批量保存：只收集版本号，留到整批结束后统一校验

  handleWriteDataVersion(storeData.dataVersion, batchVersionContext, storeData);

  return storeData;
}

// ============================================================
// 手动重新检查超时任务
// 每次点击只检查一次，不调用 /api/save
// ============================================================

timeoutRetryPanel.addEventListener("click", async (event) => {
  const button = event.target.closest("button[data-bookmark-id]");

  if (!button) return;

  const bookmarkId = button.dataset.bookmarkId;

  const task = timeoutTasks.find((item) => String(item.bookmarkId) === String(bookmarkId));

  if (!task || task.checking) return;

  task.checking = true;

  saveTimeoutTasks();
  renderTimeoutTasks();

  try {
    // 只检查一次原来的 Karakeep 任务
    const checkRes = await fetch(`/api/check-status?id=${encodeURIComponent(bookmarkId)}`);

    if (!checkRes.ok) {
      throw new Error(`检查抓取状态失败，HTTP ${checkRes.status}`);
    }

    const checkData = await checkRes.json();

    // Karakeep 仍在抓取
    if (checkData.status !== "success") {
      alert("该链接仍在抓取中，请稍后再手动检查。");

      task.checking = false;

      saveTimeoutTasks();
      renderTimeoutTasks();

      return;
    }

    // 抓取成功，转存图片并写入 D1
    const storeData = await saveCrawledBookmark(checkData, task.categoryPath);

    // 保存完成，移除超时记录
    timeoutTasks = timeoutTasks.filter((item) => String(item.bookmarkId) !== String(bookmarkId));

    saveTimeoutTasks();
    renderTimeoutTasks();

    // 只有真正新增书签才刷新列表
    if (!storeData.duplicate) {
      await loadCards();
    }

    alert(storeData.duplicate ? "检查成功，但该链接已经存在于数据库中。" : "重新检查成功，书签已保存。");
  } catch (e) {
    console.error("手动重新检查失败：", bookmarkId, e);

    task.checking = false;

    saveTimeoutTasks();
    renderTimeoutTasks();

    alert(e.message || "重新检查失败，请稍后重试。");
  }
});

// ---------- 保存按钮 ----------
saveBtn.onclick = async () => {
  // 按行读取链接
  const rawLines = urlInput.value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  if (rawLines.length === 0) {
    return alert("请输入链接，每行一个");
  }

  // ---------- 检查 URL 格式 ----------
  const validUrls = [];
  let invalidCount = 0;

  for (const item of rawLines) {
    try {
      const parsed = new URL(item);

      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error("无效协议");
      }

      validUrls.push(item);
    } catch (e) {
      invalidCount++;
    }
  }

  if (validUrls.length === 0) {
    return alert("没有有效的链接，请检查输入内容");
  }

  // ---------- 去除本次输入中的重复链接 ----------
  const uniqueUrls = [...new Set(validUrls)];

  const inputDuplicateCount = validUrls.length - uniqueUrls.length;

  if (uniqueUrls.length > 20) {
    return alert("单次最多保存 20 个链接");
  }

  // ---------- 保存状态 ----------
  saveBtn.disabled = true;
  saveBtn.classList.add("opacity-50");

  statusText.classList.remove("hidden");
  statusText.innerText = "正在检查数据库中的重复链接...";

  let successCount = 0;
  let duplicateCount = 0;
  let failedCount = 0;
  let completedCount = 0;

  let shouldClearInput = false;

  // 更新进度
  function updateProgress(total) {
    statusText.innerText = `正在处理 ${completedCount}/${total} 个链接` + `（成功 ${successCount}，重复 ${duplicateCount}，失败 ${failedCount}）`;
  }

  // ---------- 单个链接处理 ----------
  async function processOne(targetUrl, categoryPath, batchVersionContext = null) {
    // 提前声明，确保发生超时时仍然可以保存 bookmarkId
    let bookmarkId = null;

    try {
      // 1. 提交 Karakeep
      const saveRes = await fetch("/api/save", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          url: targetUrl,
        }),
      });

      let saveData = {};

      try {
        saveData = await saveRes.json();
      } catch (e) {
        throw new Error("保存接口返回的数据格式错误");
      }

      if (!saveRes.ok || !saveData.success || !saveData.bookmarkId) {
        throw new Error(saveData.error || `提交链接失败，HTTP ${saveRes.status}`);
      }

      bookmarkId = saveData.bookmarkId;

      // 2. 先等待 40 秒，再检查抓取状态
      let checkData = null;

      await sleep(40000);

      // 最多检查 3 次
      for (let i = 0; i < 3; i++) {
        const checkRes = await fetch(`/api/check-status?id=${encodeURIComponent(bookmarkId)}`);

        if (!checkRes.ok) {
          throw new Error(`检查抓取状态失败，HTTP ${checkRes.status}`);
        }

        try {
          checkData = await checkRes.json();
        } catch (e) {
          throw new Error("抓取状态接口返回的数据格式错误");
        }

        // 抓取完成
        if (checkData.status === "success") {
          break;
        }

        // 尚未完成，等待 10 秒
        if (i < 2) {
          await sleep(10000);
        }
      }

      // 3. 超时：保存任务 ID，等待手动重新检查
      if (!checkData || checkData.status !== "success") {
        addTimeoutTask(bookmarkId, targetUrl, categoryPath);

        throw new Error("抓取超时，已保留任务，可稍后手动重新检查");
      }

      // 4. 抓取成功，转存图片并写入 D1
      // 批量保存期间暂不扫描关键词缓存，留到整批结束后统一处理
      const storeData = await saveCrawledBookmark(checkData, categoryPath, false, batchVersionContext);

      // 5. 统计写入结果
      if (storeData.duplicate) {
        duplicateCount++;
      } else {
        successCount++;
      }
    } catch (e) {
      failedCount++;

      console.error("单个链接保存失败：", targetUrl, e);
    } finally {
      completedCount++;
    }
  }

  try {
    // ---------- 先统一检查 D1 重复链接 ----------
    const duplicateRes = await fetch("/api/bookmarks/check-duplicates", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        urls: uniqueUrls,
      }),
    });

    let duplicateData = {};

    try {
      duplicateData = await duplicateRes.json();
    } catch (e) {
      throw new Error("批量查重接口返回的数据格式错误");
    }

    if (!duplicateRes.ok || !duplicateData.success) {
      throw new Error(duplicateData.error || `批量查重失败，HTTP ${duplicateRes.status}`);
    }

    // 已经存在于 D1 的链接
    const duplicateSet = new Set(duplicateData.duplicates || []);

    duplicateCount = duplicateSet.size;

    // 过滤掉已经保存过的链接
    const pendingUrls = uniqueUrls.filter((item) => !duplicateSet.has(item));

    // ---------- 获取本次保存使用的分类 ----------
    // 在批量任务开始前读取一次，保证整批链接使用同一个分类
    const targetCategory = window.CategoryExplorer ? window.CategoryExplorer.getPickerPath() : "/default";

    // 如果全部链接都已经存在，不再提交 Karakeep
    if (pendingUrls.length === 0) {
      shouldClearInput = true;

      const message = `处理完成：\n` + `保存成功：${successCount} 个\n` + `数据库已存在：${duplicateCount} 个\n` + `本次输入重复：${inputDuplicateCount} 个\n` + `无效链接：${invalidCount} 个\n` + `处理失败：${failedCount} 个`;

      alert(message);

      return;
    }

    // ---------- 建立本次批量保存的版本号基线 ----------
    const batchVersionContext = await createBatchDataVersionContext();

    // ---------- 最多 3 个链接同时处理 ----------
    statusText.innerText = `查重完成，准备处理 ${pendingUrls.length} 个链接...`;

    let nextIndex = 0;

    async function worker() {
      while (true) {
        const currentIndex = nextIndex++;

        if (currentIndex >= pendingUrls.length) {
          return;
        }

        const targetUrl = pendingUrls[currentIndex];

        await processOne(targetUrl, targetCategory, batchVersionContext);

        updateProgress(pendingUrls.length);
      }
    }

    const workerCount = Math.min(3, pendingUrls.length);

    const workers = Array.from({ length: workerCount }, () => worker());

    await Promise.all(workers);

    // ---------- 所有链接处理完成 ----------
    shouldClearInput = true;

    // ---------- 批量保存结束后统一校验数据版本号 ----------
    await finalizeBatchDataVersion(batchVersionContext);

    // 只有真正新增了书签，才需要刷新列表
    if (successCount > 0) {
      // 保留原有关键词缓存失效机制
      BookmarkCache.invalidateKeywordPages();

      statusText.innerText = "全部处理完成，正在刷新书签列表...";

      // 整批只刷新一次
      await loadCards();
    }

    // ---------- 最终统计 ----------
    const message = `批量处理完成：\n\n` + `保存成功：${successCount} 个\n` + `数据库已存在：${duplicateCount} 个\n` + `本次输入重复：${inputDuplicateCount} 个\n` + `无效链接：${invalidCount} 个\n` + `处理失败：${failedCount} 个`;

    alert(message);
  } catch (e) {
    console.error("批量保存过程出现异常：", e);

    alert(e.message || "批量保存过程出现异常");
  } finally {
    statusText.classList.add("hidden");

    if (shouldClearInput) {
      urlInput.value = "";
    }

    saveBtn.disabled = false;
    saveBtn.classList.remove("opacity-50");
  }
};

// 页面加载完成后初始化主页列表
document.addEventListener("DOMContentLoaded", () => {
  loadCards();
});
