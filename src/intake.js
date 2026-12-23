/**
 * 收件防抖合批状态机 & 图片/媒体解析子状态管理器（src/intake.js）
 *
 * 设计目标：
 *   1. 每会话 3 态收件状态机（IDLE / COLLECTING / PROCESSING）：
 *      - 0ms 同步占位入队并打上单调序号 seq 与消息时间戳 ts，绝不因异步下载导致乱序；
 *      - 每收到新消息即重置静默计时器（默认 3000ms），私聊不设总时长硬封顶（privateMaxWaitMs=0，
 *        连发几十条也能一次性完整收齐），群聊默认 8000ms 封顶防多人刷屏饿死；
 *      - PROCESSING 期间新到的消息自动安全落入下一批缓冲区，绝不丢消息、绝不并发撞车。
 *   2. 独立媒体解析子状态管理器（PENDING -> DOWNLOADING -> RETRYING -> READY / TIMEOUT / FAILED）：
 *      - 每张图片与原始 message_id、tagId 强绑定，0ms 后台并行预取；
 *      - 失败时在单图超时预算内自动执行 3 级原图补救：原 URL 重试 -> OneBot get_image 补原图/本地文件 -> OneBot get_msg 回源重拉；
 *      - 硬超时绝不卡死整批，原位降级为 [图片加载超时] / [图片无法加载]；迟到拉回的原图仍自动归档至 state/media/。
 *   3. 全部收齐后按 (ts 升序, seq 升序) 稳定排序，再统一分配 [图1]、[图2] 编号，文本与图片数组 1:1 精准对应。
 */
import fs from 'node:fs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const MEDIA_STATE = {
  PENDING: 'PENDING',
  DOWNLOADING: 'DOWNLOADING',
  RETRYING: 'RETRYING',
  READY: 'READY',
  TIMEOUT: 'TIMEOUT',
  FAILED: 'FAILED',
};

export const INTAKE_STATE = {
  IDLE: 'IDLE',
  COLLECTING: 'COLLECTING',
  PROCESSING: 'PROCESSING',
  COOLDOWN: 'COOLDOWN',
};

function withTimeout(promise, ms) {
  const timeoutMs = Math.max(50, Number(ms) || 50);
  let timer = null;
  return new Promise((resolve) => {
    let settled = false;
    timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve({ timedOut: true });
      }
    }, timeoutMs);
    Promise.resolve(promise).then(
      (value) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve({ timedOut: false, value });
        }
      },
      (error) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve({ timedOut: false, error });
        }
      }
    );
  });
}

function extractImageUrlsFromOneBotMessage(msg) {
  const urls = [];
  if (Array.isArray(msg)) {
    for (const seg of msg) {
      if ((seg?.type === 'image' || seg?.type === 'mface') && seg?.data?.url) {
        urls.push(String(seg.data.url));
      }
    }
  } else if (typeof msg === 'string') {
    for (const m of msg.matchAll(/\[CQ:image,([^\]]+)\]/g)) {
      const urlM = m[1].match(/(?:^|,)url=([^,\]]+)/);
      if (urlM) urls.push(decodeURIComponent(urlM[1]).replace(/&amp;/g, '&'));
    }
  }
  return urls;
}

/**
 * 独立图片 / 转发 / 短视频解析状态管理器
 */
export function createMediaTaskManager({
  downloadImage,
  sendOneBot = null,
  detectImageMime = null,
  maxImageBytes = 5242880,
  retryBackoffMs = 400,
  imageTimeoutMs = 6000,
  videoTimeoutMs = 12000,
  forwardTimeoutMs = 5000,
  onLateArchive = null,
  log = () => {},
} = {}) {
  const tasks = new Map();

  function readLocalImageFile(filePath) {
    if (!filePath || typeof filePath !== 'string') return null;
    try {
      if (!fs.existsSync(filePath)) return null;
      const buf = fs.readFileSync(filePath);
      if (!buf || buf.length === 0 || buf.length > maxImageBytes) return null;
      const mimeType =
        typeof detectImageMime === 'function' ? detectImageMime(buf, '') : 'image/jpeg';
      if (!mimeType) return null;
      return { data: buf.toString('base64'), mimeType };
    } catch {
      return null;
    }
  }

  function decodeBase64Image(rawBase64) {
    if (!rawBase64 || typeof rawBase64 !== 'string') return null;
    try {
      const cleaned = rawBase64.replace(/^data:[^;]+;base64,/, '').trim();
      const buf = Buffer.from(cleaned, 'base64');
      if (!buf || buf.length === 0 || buf.length > maxImageBytes) return null;
      const mimeType =
        typeof detectImageMime === 'function' ? detectImageMime(buf, '') : 'image/jpeg';
      if (!mimeType) return null;
      return { data: buf.toString('base64'), mimeType };
    } catch {
      return null;
    }
  }

  function startImageTask({
    tagId,
    sourceMsgId = '',
    scope = 'private',
    groupId = null,
    userId = '',
    url = '',
    file = '',
    localPath = '',
    imgIndex = 0,
    isQuoted = false,
  }) {
    const task = {
      tagId,
      kind: 'image',
      sourceMsgId: String(sourceMsgId || ''),
      scope,
      groupId,
      userId,
      url: String(url || ''),
      file: String(file || ''),
      localPath: String(localPath || ''),
      imgIndex: Number(imgIndex || 0),
      isQuoted: Boolean(isQuoted),
      state: MEDIA_STATE.PENDING,
      attempt: 0,
      recovered: false,
      recoveryStage: '',
      result: null,
      error: '',
      startedAt: Date.now(),
      finishedAt: 0,
      promise: null,
    };

    const run = async () => {
      try {
        // 优先直接读取已有本地路径（零网络开销）
        if (task.localPath) {
          const localImg = readLocalImageFile(task.localPath);
          if (localImg) {
            finalizeSuccess(task, localImg, false, 'local_path');
            return task;
          }
        }

        // 第 0/1 级：直接下载原 URL，失败则退避重试 1 次
        if (task.url && typeof downloadImage === 'function') {
          task.state = MEDIA_STATE.DOWNLOADING;
          task.attempt += 1;
          let img = await downloadImage(task.url, maxImageBytes).catch(() => null);
          if (img) {
            finalizeSuccess(task, img, false, 'direct_url');
            return task;
          }
          task.state = MEDIA_STATE.RETRYING;
          if (retryBackoffMs > 0) await sleep(retryBackoffMs);
          task.attempt += 1;
          img = await downloadImage(task.url, maxImageBytes).catch(() => null);
          if (img) {
            finalizeSuccess(task, img, true, 'url_retry');
            return task;
          }
        }

        // 第 2 级：调 OneBot get_image 补回原图（本地缓存文件 / base64 / 刷新后的 URL）
        if (task.file && typeof sendOneBot === 'function') {
          task.state = MEDIA_STATE.RETRYING;
          task.attempt += 1;
          try {
            const res = await sendOneBot('get_image', { file: task.file });
            const d = res?.data || {};
            let img = readLocalImageFile(d.file || d.path || '');
            if (!img && d.base64) img = decodeBase64Image(d.base64);
            if (!img && d.url && d.url !== task.url && typeof downloadImage === 'function') {
              img = await downloadImage(d.url, maxImageBytes).catch(() => null);
            }
            if (img) {
              finalizeSuccess(task, img, true, 'get_image');
              return task;
            }
          } catch {}
        }

        // 第 3 级：按原始 sourceMsgId 调 OneBot get_msg 回源重拉最新图片 URL
        if (task.sourceMsgId && typeof sendOneBot === 'function' && typeof downloadImage === 'function') {
          task.state = MEDIA_STATE.RETRYING;
          task.attempt += 1;
          try {
            const numId = /^-?\d+$/.test(task.sourceMsgId) ? Number(task.sourceMsgId) : task.sourceMsgId;
            const res = await sendOneBot('get_msg', { message_id: numId });
            const freshUrls = extractImageUrlsFromOneBotMessage(res?.data?.message || res?.data?.raw_message);
            const candidateUrl = freshUrls[task.imgIndex] || freshUrls[0] || '';
            if (candidateUrl) {
              const img = await downloadImage(candidateUrl, maxImageBytes).catch(() => null);
              if (img) {
                finalizeSuccess(task, img, true, 'get_msg');
                return task;
              }
            }
          } catch {}
        }

        if (task.state !== MEDIA_STATE.TIMEOUT) {
          task.state = MEDIA_STATE.FAILED;
          task.error = 'all_stages_failed';
        }
        task.finishedAt = Date.now();
        return task;
      } catch (err) {
        if (task.state !== MEDIA_STATE.TIMEOUT) {
          task.state = MEDIA_STATE.FAILED;
          task.error = err?.message || String(err);
        }
        task.finishedAt = Date.now();
        return task;
      }
    };

    function finalizeSuccess(t, img, recovered, stage) {
      t.result = img;
      t.recovered = Boolean(recovered);
      t.recoveryStage = stage;
      t.finishedAt = Date.now();
      if (t.state === MEDIA_STATE.TIMEOUT) {
        // 已经超时降级发出，但原图迟到补救成功 -> 悄悄归档进 state/media/ 供后续引用查看
        if (!t.isQuoted && t.sourceMsgId && typeof onLateArchive === 'function') {
          try {
            onLateArchive({
              sourceMsgId: t.sourceMsgId,
              scope: t.scope,
              groupId: t.groupId,
              userId: t.userId,
              image: img,
            });
            log(`[media] 迟到原图已后台补档 (tag=${t.tagId}, msg_id=${t.sourceMsgId}, via=${stage})`);
          } catch {}
        }
        return;
      }
      t.state = MEDIA_STATE.READY;
      if (recovered) {
        log(`[media] 图片自动补救成功 (tag=${t.tagId}, msg_id=${t.sourceMsgId}, via=${stage}, attempts=${t.attempt})`);
      }
    }

    task.promise = run();
    tasks.set(tagId, task);
    return task;
  }

  function startGenericTask({ tagId, kind, sourceMsgId = '', runFn }) {
    const task = {
      tagId,
      kind,
      sourceMsgId: String(sourceMsgId || ''),
      state: MEDIA_STATE.DOWNLOADING,
      result: null,
      error: '',
      startedAt: Date.now(),
      finishedAt: 0,
      promise: null,
    };
    task.promise = Promise.resolve()
      .then(() => runFn())
      .then((res) => {
        task.result = res;
        task.finishedAt = Date.now();
        if (task.state !== MEDIA_STATE.TIMEOUT) task.state = MEDIA_STATE.READY;
        return task;
      })
      .catch((err) => {
        task.error = err?.message || String(err);
        task.finishedAt = Date.now();
        if (task.state !== MEDIA_STATE.TIMEOUT) task.state = MEDIA_STATE.FAILED;
        return task;
      });
    tasks.set(tagId, task);
    return task;
  }

  async function awaitTask(task, timeoutMs) {
    if (!task) return null;
    if (task.state === MEDIA_STATE.READY || task.state === MEDIA_STATE.FAILED) return task;
    const elapsed = Date.now() - task.startedAt;
    const remaining = Math.max(50, Number(timeoutMs || 5000) - elapsed);
    const res = await withTimeout(task.promise, remaining);
    if (res.timedOut && task.state !== MEDIA_STATE.READY && task.state !== MEDIA_STATE.FAILED) {
      task.state = MEDIA_STATE.TIMEOUT;
      task.error = 'timeout';
      log(`[media] 解析超时降级占位 (tag=${task.tagId}, kind=${task.kind}, msg_id=${task.sourceMsgId}, elapsed=${Date.now() - task.startedAt}ms)`);
    }
    return task;
  }

  async function awaitBatch(items, overrides = {}) {
    const imgMs = Math.max(1000, Number(overrides.imageTimeoutMs ?? imageTimeoutMs));
    const vidMs = Math.max(2000, Number(overrides.videoTimeoutMs ?? videoTimeoutMs));
    const fwdMs = Math.max(1000, Number(overrides.forwardTimeoutMs ?? forwardTimeoutMs));
    const waiters = [];
    for (const item of items) {
      if (item.forwardTask) waiters.push(awaitTask(item.forwardTask, fwdMs));
      if (item.quoteTask) waiters.push(awaitTask(item.quoteTask, fwdMs));
      if (item.videoTask) waiters.push(awaitTask(item.videoTask, vidMs));
      for (const imgTask of item.imageTasks || []) {
        waiters.push(awaitTask(imgTask, imgMs));
      }
    }
    if (waiters.length > 0) {
      await Promise.allSettled(waiters);
    }
    // 补充下载被引用消息或合并转发刚展开出的图片（不阻塞首轮并行下载，且受同样单图硬超时约束）
    const extraWaiters = [];
    for (const item of items) {
      const existingUrls = new Set((item.imageTasks || []).map((t) => t.url).filter(Boolean));
      const extraImgSpecs = [];
      if (item.forwardTask?.state === MEDIA_STATE.READY && item.forwardTask.result?.imageUrls?.length) {
        for (const u of item.forwardTask.result.imageUrls) {
          if (u && !existingUrls.has(u)) {
            existingUrls.add(u);
            extraImgSpecs.push({ url: u, isQuoted: false });
          }
        }
      }
      const qObj = item.quotedMessage || (item.quoteTask?.state === MEDIA_STATE.READY ? item.quoteTask.result : null);
      if (qObj?.imageUrls?.length) {
        for (const u of qObj.imageUrls.slice(0, 2)) {
          if (u && !existingUrls.has(u)) {
            existingUrls.add(u);
            extraImgSpecs.push({ url: u, isQuoted: true });
          }
        }
      }
      if (extraImgSpecs.length > 0) {
        if (!Array.isArray(item.imageTasks)) item.imageTasks = [];
        for (let k = 0; k < extraImgSpecs.length; k++) {
          const spec = extraImgSpecs[k];
          const t = startImageTask({
            tagId: `m${item.seq || item.messageId || 'x'}_ex${k}`,
            sourceMsgId: item.messageId || '',
            scope: item.isGroup ? 'group' : 'private',
            groupId: item.groupId ?? null,
            userId: item.userId || '',
            url: spec.url,
            imgIndex: item.imageTasks.length,
            isQuoted: spec.isQuoted,
          });
          item.imageTasks.push(t);
          extraWaiters.push(awaitTask(t, imgMs));
        }
      }
    }
    if (extraWaiters.length > 0) {
      await Promise.allSettled(extraWaiters);
    }
    // 清理本批在索引表里的引用（迟到任务自身仍持有闭包完成归档）
    for (const item of items) {
      if (item.forwardTask) tasks.delete(item.forwardTask.tagId);
      if (item.quoteTask) tasks.delete(item.quoteTask.tagId);
      if (item.videoTask) tasks.delete(item.videoTask.tagId);
      for (const imgTask of item.imageTasks || []) {
        tasks.delete(imgTask.tagId);
      }
    }
  }

  return {
    startImageTask,
    startGenericTask,
    awaitBatch,
    getActiveCount: () => tasks.size,
  };
}

/**
 * 将已排序且完成媒体收口的 batch 编译为「文本轨 + 图片轨」双轨对象
 */
export function compileIntakeBatch(sortedItems, { maxBatchImages = 4, identifyImage = null } = {}) {
  const images = [];
  const videoNotes = [];
  const archiveGroups = new Map();
  const stats = {
    msgCount: sortedItems.length,
    readyImages: 0,
    recoveredImages: 0,
    timeoutImages: 0,
    failedImages: 0,
    cappedImages: 0,
  };

  function ensureArchiveGroup(item) {
    const key = String(item.messageId || `seq_${item.seq}`);
    if (!archiveGroups.has(key)) {
      archiveGroups.set(key, {
        messageId: String(item.messageId || ''),
        event: item.event,
        text: item.text || '',
        images: [],
        matchedMemeNames: [],
        videoTranscript: '',
      });
    }
    return archiveGroups.get(key);
  }

  const isMultiMsg = sortedItems.length > 1;
  const distinctSpeakers = new Set(sortedItems.map((it) => String(it.userId || '')));
  const showSpeakerPrefix = sortedItems[0]?.isGroup && distinctSpeakers.size > 1;
  const lineTexts = [];
  const rawTextParts = [];

  for (const item of sortedItems) {
    let baseText = String(item.text || '').trim();
    const group = ensureArchiveGroup(item);

    // 1. 合并转发解析结果
    if (item.forwardTask) {
      if (item.forwardTask.state === MEDIA_STATE.READY && item.forwardTask.result?.expandedCount > 0) {
        baseText = String(item.forwardTask.result.text || baseText).trim();
        group.text = baseText;
      } else if (item.forwardTask.state === MEDIA_STATE.TIMEOUT) {
        baseText = baseText ? `${baseText} [合并转发展开超时]` : '[合并转发展开超时]';
      }
    }

    // 2. 引用消息前缀
    let replyHint = '';
    const qRes =
      item.quotedMessage ||
      (item.quoteTask?.state === MEDIA_STATE.READY ? item.quoteTask.result : null);
    if (item.replyId) {
      if (qRes && qRes.text) {
        const extraImgNote = qRes.imageUrls?.length > 0 && qRes.text !== '[图片]' ? '（含图片）' : '';
        if (qRes.isForward || qRes.text.startsWith('[合并转发')) {
          replyHint = `[引用了 ${qRes.sender} 的合并转发(id=${item.replyId})${extraImgNote}：\n${qRes.text.slice(0, 5000)}\n] `;
        } else {
          const snippet = qRes.text.replace(/\s+/g, ' ').slice(0, 220);
          replyHint = `[引用了 ${qRes.sender} 的消息(id=${item.replyId}): 「${snippet}」${extraImgNote}] `;
        }
      } else {
        replyHint = `[引用了消息 id=${item.replyId}] `;
      }
    }

    // 3. 图片轨与文本轨按原位严格对齐编号 [图1]、[图2]...（若命中自家本地表情包指纹则直接附带认亲标注）
    const imgTags = [];
    for (const imgTask of item.imageTasks || []) {
      if (imgTask.state === MEDIA_STATE.READY && imgTask.result) {
        stats.readyImages += 1;
        if (imgTask.recovered) stats.recoveredImages += 1;
        const matched = typeof identifyImage === 'function' ? identifyImage(imgTask.result) : null;
        if (!imgTask.isQuoted) {
          group.images.push(imgTask.result);
          if (matched?.stem) group.matchedMemeNames.push(matched.stem);
        }
        const selfMemeHint = matched?.stem ? `（你自己的本地表情包：${matched.stem}）` : '';
        if (images.length < maxBatchImages) {
          images.push(imgTask.result);
          imgTags.push(`[图${images.length}${selfMemeHint}]`);
        } else {
          stats.cappedImages += 1;
          imgTags.push(matched?.stem ? `[图片未展开：你的表情包「${matched.stem}」]` : '[图片未展开（本批已达上限）]');
        }
      } else if (imgTask.state === MEDIA_STATE.TIMEOUT) {
        stats.timeoutImages += 1;
        imgTags.push('[图片加载超时]');
      } else {
        stats.failedImages += 1;
        imgTags.push('[图片无法加载]');
      }
    }

    // 4. 短视频解析结果（分镜图 + 语音字幕）
    const vidTags = [];
    if (item.videoTask) {
      if (item.videoTask.state === MEDIA_STATE.READY && item.videoTask.result) {
        const vRes = item.videoTask.result;
        for (const vImg of vRes.images || []) {
          if (item.hasOwnVideo) group.images.push(vImg);
          if (images.length < maxBatchImages) {
            images.push(vImg);
            vidTags.push(`[图${images.length}:视频分镜]`);
          }
        }
        for (const note of vRes.notes || []) {
          videoNotes.push(note);
        }
        if (vRes.transcripts?.length > 0 && item.hasOwnVideo) {
          group.videoTranscript = String(vRes.transcripts[0] || '').slice(0, 180);
        }
      } else if (item.videoTask.state === MEDIA_STATE.TIMEOUT) {
        vidTags.push('[视频解析超时]');
      } else if (item.videoTask.state === MEDIA_STATE.FAILED) {
        vidTags.push('[视频无法解析]');
      }
    }

    const mediaSuffix = [...imgTags, ...vidTags].join(' ');
    const fallbackLabel =
      !baseText && !mediaSuffix
        ? item.isAtMe && item.replyId
          ? '（引用上述消息并 @ 了你，请你看看）'
          : item.isAtMe
            ? '（单独 @ 了你一下）'
            : item.replyId
              ? '（引用了上述消息）'
              : ''
        : '';

    const body = [baseText, mediaSuffix, fallbackLabel].filter(Boolean).join(' ').trim();
    if (baseText) rawTextParts.push(baseText);
    if (!body && !replyHint) continue;

    const speakerPrefix = showSpeakerPrefix
      ? `${item.senderLabel}(${item.userId}): `
      : isMultiMsg && item.isGroup
        ? `${item.senderLabel}: `
        : '';
    lineTexts.push(`${speakerPrefix}${replyHint}${body}`.trim());
  }

  // 主导消息：优先最后一条显式触发消息，否则最后一条消息
  const primaryItem =
    [...sortedItems].reverse().find((it) => it.isTrigger) || sortedItems[sortedItems.length - 1];

  return {
    items: sortedItems,
    primaryItem,
    mergedText: lineTexts.join('\n'),
    rawCombinedText: rawTextParts.join('\n'),
    images,
    videoNotes,
    archiveGroups: [...archiveGroups.values()],
    stats,
  };
}

/**
 * 每会话 4 态收件合批状态管理器（IDLE / COLLECTING / PROCESSING / COOLDOWN）
 *
 * 完整周期：
 *   IDLE -> COLLECTING（攒消息合集）-> PROCESSING（一次总结性整体回复）
 *        -> COOLDOWN（回复完后再次开启延时窗口，继续把期间新消息攒成合集）
 *        -> 有触发消息则汇总进入下一轮总结回复，无消息/无触发则安静回到 IDLE。
 */
export function createChatIntakeManager({
  mediaManager,
  getConfig = () => ({}),
  identifyImage = null,
  onFlush,
  log = () => {},
} = {}) {
  const sessions = new Map();
  let globalSeq = 0;

  function readIntakeCfg() {
    const raw = getConfig() || {};
    return {
      enabled: raw.enabled !== false,
      debounceMs: Math.max(0, Number(raw.debounceMs ?? 3000)),
      privateMaxWaitMs: Math.max(0, Number(raw.privateMaxWaitMs ?? 0)),
      groupMaxWaitMs: Math.max(0, Number(raw.groupMaxWaitMs ?? 10000)),
      privatePostReplyDelayMs: Math.max(0, Number(raw.privatePostReplyDelayMs ?? 4000)),
      groupPostReplyDelayMs: Math.max(0, Number(raw.groupPostReplyDelayMs ?? 10000)),
      maxBatchMessages: Math.max(1, Math.min(200, Number(raw.maxBatchMessages ?? 50))),
      maxBatchImages: Math.max(1, Math.min(12, Number(raw.maxBatchImages ?? 4))),
      imageTimeoutMs: Math.max(1000, Number(raw.imageTimeoutMs ?? 6000)),
      videoTimeoutMs: Math.max(2000, Number(raw.videoTimeoutMs ?? 12000)),
      forwardTimeoutMs: Math.max(1000, Number(raw.forwardTimeoutMs ?? 5000)),
    };
  }

  function getOrCreate(chatKey) {
    let st = sessions.get(chatKey);
    if (!st) {
      st = {
        status: INTAKE_STATE.IDLE,
        buffer: [],
        idleTimer: null,
        maxWaitTimer: null,
        cooldownTimer: null,
        cooldownUntil: 0,
        cooldownFirstMsgHandled: false,
        triggerUserId: '',
        isGroup: false,
      };
      sessions.set(chatKey, st);
    }
    return st;
  }

  function clearTimers(st) {
    if (st.idleTimer) {
      clearTimeout(st.idleTimer);
      st.idleTimer = null;
    }
    if (st.maxWaitTimer) {
      clearTimeout(st.maxWaitTimer);
      st.maxWaitTimer = null;
    }
    if (st.cooldownTimer) {
      clearTimeout(st.cooldownTimer);
      st.cooldownTimer = null;
    }
  }

  function armIdleTimer(chatKey, st, cfg, customDelayMs = null) {
    if (st.idleTimer) clearTimeout(st.idleTimer);
    const waitMs = customDelayMs != null ? Math.max(0, Number(customDelayMs)) : cfg.debounceMs;
    if (waitMs <= 0) {
      st.idleTimer = null;
      void flush(chatKey);
      return;
    }
    st.idleTimer = setTimeout(() => {
      st.idleTimer = null;
      void flush(chatKey);
    }, waitMs);
  }

  function armMaxWaitTimer(chatKey, st, cfg, minFloorMs = 0) {
    if (st.maxWaitTimer) return;
    const rawMaxWait = st.isGroup ? cfg.groupMaxWaitMs : cfg.privateMaxWaitMs;
    if (rawMaxWait > 0) {
      const effectiveMaxWait = Math.max(rawMaxWait, Math.max(0, Number(minFloorMs) || 0));
      st.maxWaitTimer = setTimeout(() => {
        st.maxWaitTimer = null;
        void flush(chatKey);
      }, effectiveMaxWait);
    }
  }

  function armCooldownTimer(chatKey, st, delayMs) {
    if (st.cooldownTimer) {
      clearTimeout(st.cooldownTimer);
      st.cooldownTimer = null;
    }
    const waitMs = Math.max(0, Number(delayMs) || 0);
    st.cooldownTimer = setTimeout(() => {
      st.cooldownTimer = null;
      if (st.status !== INTAKE_STATE.COOLDOWN) return;
      const latestCfg = readIntakeCfg();
      const hasTrigger = st.buffer.some((it) => it.isTrigger);
      if (st.buffer.length === 0 || !hasTrigger) {
        clearTimers(st);
        st.buffer = [];
        st.cooldownUntil = 0;
        st.cooldownFirstMsgHandled = false;
        st.status = INTAKE_STATE.IDLE;
        sessions.delete(chatKey);
        return;
      }
      const lastItem = st.buffer[st.buffer.length - 1];
      const sinceLast = Date.now() - Number(lastItem?.receivedAt || 0);
      if (
        st.buffer.length >= latestCfg.maxBatchMessages ||
        latestCfg.debounceMs <= 0 ||
        sinceLast >= latestCfg.debounceMs
      ) {
        void flush(chatKey);
        return;
      }
      // 延时窗口刚到期但对方 1~2 秒前还在打字 -> 补齐剩余静默时间再一次性汇总提交，避免半路截断
      st.status = INTAKE_STATE.COLLECTING;
      const firstTrigger = st.buffer.find((it) => it.isTrigger) || st.buffer[0];
      st.triggerUserId = String(firstTrigger?.userId || '');
      st.isGroup = Boolean(firstTrigger?.isGroup);
      armIdleTimer(chatKey, st, latestCfg, latestCfg.debounceMs - sinceLast);
      armMaxWaitTimer(chatKey, st, latestCfg);
    }, waitMs);
  }

  function enterPostReplyCooldown(chatKey, st, cfg, wasGroup) {
    clearTimers(st);
    const postDelay = wasGroup ? cfg.groupPostReplyDelayMs : cfg.privatePostReplyDelayMs;
    if (!cfg.enabled || postDelay <= 0) {
      st.cooldownUntil = 0;
      st.cooldownFirstMsgHandled = false;
      if (st.buffer.length > 0 && st.buffer.some((it) => it.isTrigger)) {
        st.status = INTAKE_STATE.COLLECTING;
        const firstTrigger = st.buffer.find((it) => it.isTrigger) || st.buffer[0];
        st.triggerUserId = String(firstTrigger?.userId || '');
        st.isGroup = Boolean(firstTrigger?.isGroup);
        if (st.buffer.length >= cfg.maxBatchMessages) {
          void flush(chatKey);
        } else {
          armIdleTimer(chatKey, st, cfg);
          armMaxWaitTimer(chatKey, st, cfg);
        }
      } else {
        st.buffer = [];
        st.status = INTAKE_STATE.IDLE;
        sessions.delete(chatKey);
      }
      return;
    }

    // 回复完之后再次开启收件延时窗口（COOLDOWN）：期间到来的消息统一攒进合集，绝不提前抢跑逐条回复
    st.status = INTAKE_STATE.COOLDOWN;
    st.isGroup = Boolean(wasGroup);
    st.triggerUserId = '';
    st.cooldownUntil = Date.now() + postDelay;
    st.cooldownFirstMsgHandled = false;
    if (st.buffer.length >= cfg.maxBatchMessages && st.buffer.some((it) => it.isTrigger)) {
      void flush(chatKey);
      return;
    }
    armCooldownTimer(chatKey, st, postDelay);
  }

  function notifyReplied(chatKey, isGroup = false) {
    if (!chatKey) return;
    const cfg = readIntakeCfg();
    if (!cfg.enabled) return;
    const postDelay = isGroup ? cfg.groupPostReplyDelayMs : cfg.privatePostReplyDelayMs;
    if (postDelay <= 0) return;

    const existing = sessions.get(chatKey);
    if (existing?.status === INTAKE_STATE.PROCESSING) {
      // 普通合批流程结束后由 flush().finally 统一进入 COOLDOWN，此处不重复抢设
      return;
    }
    if (existing?.status === INTAKE_STATE.COLLECTING) {
      // 主动冒泡/拍一拍/提醒发出时恰好有消息在 COLLECTING：至少再给足 max(postDelay, debounceMs) 缓冲
      const extendMs = Math.max(postDelay, cfg.debounceMs);
      existing.cooldownUntil = Math.max(existing.cooldownUntil || 0, Date.now() + extendMs);
      armIdleTimer(chatKey, existing, cfg, extendMs);
      return;
    }
    const st = getOrCreate(chatKey);
    enterPostReplyCooldown(chatKey, st, cfg, Boolean(isGroup));
  }

  async function flush(chatKey) {
    const st = sessions.get(chatKey);
    if (!st || st.status === INTAKE_STATE.PROCESSING) return;
    clearTimers(st);
    if (st.buffer.length === 0) {
      st.status = INTAKE_STATE.IDLE;
      sessions.delete(chatKey);
      return;
    }
    // 守卫：合集里必须至少包含 1 条真正触发唤醒的消息，纯群聊水话直接静默丢弃不浪费额度
    if (!st.buffer.some((it) => it.isTrigger)) {
      st.buffer = [];
      st.status = INTAKE_STATE.IDLE;
      sessions.delete(chatKey);
      return;
    }

    const cfg = readIntakeCfg();
    const wasGroup = Boolean(st.isGroup || st.buffer[0]?.isGroup);
    // 原子切走本批数组：收口等图和模型思考/回复期间新来的消息全部落进全新的 st.buffer
    const batch = st.buffer;
    st.buffer = [];
    st.status = INTAKE_STATE.PROCESSING;

    let didInvokeFlush = false;
    try {
      if (mediaManager) {
        await mediaManager.awaitBatch(batch, {
          imageTimeoutMs: cfg.imageTimeoutMs,
          videoTimeoutMs: cfg.videoTimeoutMs,
          forwardTimeoutMs: cfg.forwardTimeoutMs,
        });
      }
      // 全部收齐后按 (QQ原始时间戳 ts 升序, 本地到达序号 seq 升序) 稳定排序
      batch.sort((a, b) => (Number(a.ts || 0) - Number(b.ts || 0)) || (a.seq - b.seq));
      const compiled = compileIntakeBatch(batch, { maxBatchImages: cfg.maxBatchImages, identifyImage });
      if (compiled.items.length > 1 || compiled.stats.timeoutImages > 0 || compiled.stats.recoveredImages > 0) {
        log(
          `[intake] 合批提交 ${chatKey}: ${compiled.stats.msgCount} 条消息, 图=${compiled.images.length}` +
            `${compiled.stats.recoveredImages > 0 ? `(补救${compiled.stats.recoveredImages})` : ''}` +
            `${compiled.stats.timeoutImages > 0 ? `(超时${compiled.stats.timeoutImages})` : ''}` +
            `${compiled.stats.failedImages > 0 ? `(失败${compiled.stats.failedImages})` : ''}`
        );
      }
      if (typeof onFlush === 'function') {
        didInvokeFlush = true;
        await onFlush(chatKey, compiled);
      }
    } catch (err) {
      log(`[intake] 合批处理异常 (${chatKey}):`, err?.message || err);
    } finally {
      const latestCfg = readIntakeCfg();
      if (didInvokeFlush) {
        enterPostReplyCooldown(chatKey, st, latestCfg, wasGroup);
      } else if (st.buffer.length > 0 && st.buffer.some((it) => it.isTrigger)) {
        st.status = INTAKE_STATE.COLLECTING;
        armIdleTimer(chatKey, st, latestCfg);
        armMaxWaitTimer(chatKey, st, latestCfg);
      } else {
        st.buffer = [];
        st.status = INTAKE_STATE.IDLE;
        sessions.delete(chatKey);
      }
    }
  }

  function enqueue(chatKey, rawItem) {
    const cfg = readIntakeCfg();
    const st = getOrCreate(chatKey);
    const item = {
      ...rawItem,
      seq: ++globalSeq,
      ts: Number(rawItem.ts || 0) || Math.floor(Date.now() / 1000),
      receivedAt: Date.now(),
    };
    st.buffer.push(item);

    if (st.status === INTAKE_STATE.PROCESSING) {
      // 上一批还在收口或思考/回复中，静默攒进下一批合集数组
      return { queued: true, status: st.status, bufferedCount: st.buffer.length, seq: item.seq };
    }

    if (st.status === INTAKE_STATE.COOLDOWN) {
      // 回复后延时窗口内：持续把新消息收入合集数组，只有触及单批安全上限且有触发时才提前提交
      if (st.buffer.length >= cfg.maxBatchMessages && st.buffer.some((it) => it.isTrigger)) {
        void flush(chatKey);
        return { queued: true, status: INTAKE_STATE.PROCESSING, bufferedCount: 0, seq: item.seq };
      }
      // 方案 A：回后延时期间收到新消息（尤其 1 秒内秒回），立即重设/顺延计时：
      // - 首条进入 COOLDOWN 的有效消息：至少从当前时刻起完整等足 max(postDelay, debounceMs)，避免回后延时与防抖重叠被吃掉；
      // - 后续继续连发的消息：按 max(剩余回后延时, debounceMs) 顺延，群聊同时挂上 maxWait 兜底防饿死。
      const shouldExtendCooldown =
        !st.isGroup ||
        Boolean(item.isOwner) ||
        Boolean(item.isTrigger) ||
        Boolean(item.isExplicitTrigger) ||
        (st.triggerUserId && String(item.userId || '') === st.triggerUserId);
      if (shouldExtendCooldown) {
        if (!st.triggerUserId && (item.isTrigger || item.isOwner)) {
          st.triggerUserId = String(item.userId || '');
        }
        const postDelay = st.isGroup ? cfg.groupPostReplyDelayMs : cfg.privatePostReplyDelayMs;
        const now = Date.now();
        const remainingCooldown = Math.max(0, Number(st.cooldownUntil || 0) - now);
        let waitMs;
        if (!st.cooldownFirstMsgHandled) {
          st.cooldownFirstMsgHandled = true;
          waitMs = Math.max(postDelay, cfg.debounceMs);
          st.cooldownUntil = Math.max(Number(st.cooldownUntil || 0), now + waitMs);
        } else {
          waitMs = Math.max(remainingCooldown, cfg.debounceMs);
        }
        armCooldownTimer(chatKey, st, waitMs);
        armMaxWaitTimer(chatKey, st, cfg, waitMs);
      }
      return { queued: true, status: st.status, bufferedCount: st.buffer.length, seq: item.seq };
    }

    if (!cfg.enabled || cfg.debounceMs <= 0) {
      st.isGroup = Boolean(item.isGroup);
      st.triggerUserId = String(item.userId || '');
      void flush(chatKey);
      return { queued: true, status: INTAKE_STATE.PROCESSING, bufferedCount: 0, seq: item.seq };
    }

    if (st.status === INTAKE_STATE.IDLE) {
      st.status = INTAKE_STATE.COLLECTING;
      st.isGroup = Boolean(item.isGroup);
      st.triggerUserId = String(item.userId || '');
      if (st.buffer.length >= cfg.maxBatchMessages) {
        void flush(chatKey);
      } else {
        armIdleTimer(chatKey, st, cfg);
        armMaxWaitTimer(chatKey, st, cfg);
      }
      return { queued: true, status: st.status, bufferedCount: st.buffer.length, seq: item.seq };
    }

    // 已处于 COLLECTING 态
    if (st.buffer.length >= cfg.maxBatchMessages) {
      void flush(chatKey);
      return { queued: true, status: INTAKE_STATE.PROCESSING, bufferedCount: 0, seq: item.seq };
    }

    // 私聊每收一条都重置静默计时；群聊同一触发人、主人补发或新的显式触发均重置（其他路人插话只收录不重置）
    const shouldResetTimer =
      !st.isGroup ||
      Boolean(item.isOwner) ||
      String(item.userId || '') === st.triggerUserId ||
      Boolean(item.isExplicitTrigger);
    if (shouldResetTimer) {
      armIdleTimer(chatKey, st, cfg);
    }
    return { queued: true, status: st.status, bufferedCount: st.buffer.length, seq: item.seq };
  }

  function hasActiveCollecting(chatKey) {
    const st = sessions.get(chatKey);
    return Boolean(
      st &&
        (st.status === INTAKE_STATE.COLLECTING ||
          st.status === INTAKE_STATE.COOLDOWN ||
          st.status === INTAKE_STATE.PROCESSING)
    );
  }

  function getStatus(chatKey) {
    const st = sessions.get(chatKey);
    return st ? st.status : INTAKE_STATE.IDLE;
  }

  function cancel(chatKey) {
    const st = sessions.get(chatKey);
    if (!st) return 0;
    clearTimers(st);
    const dropped = st.buffer.length;
    st.buffer = [];
    if (st.status !== INTAKE_STATE.PROCESSING) {
      st.status = INTAKE_STATE.IDLE;
      sessions.delete(chatKey);
    }
    return dropped;
  }

  return {
    enqueue,
    flush,
    cancel,
    notifyReplied,
    hasActiveCollecting,
    getStatus,
    nextSeq: () => globalSeq,
  };
}
