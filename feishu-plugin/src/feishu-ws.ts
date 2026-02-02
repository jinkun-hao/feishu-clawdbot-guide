/**
 * 飞书长连接 (WebSocket) 接收事件
 * 文档：https://open.feishu.cn/document/server-docs/event-subscription-guide/event-subscription-configure-/subscribe-to-events
 * 选择「使用长连接接收事件」时，无需公网域名、无需加密策略，事件通过 SDK 的 WebSocket 通道推送。
 */
import * as Lark from "@larksuiteoapi/node-sdk";
import type { ChannelGatewayContext, PluginRuntime } from "clawdbot/plugin-sdk";
import { getFeishuRuntime } from "./runtime.js";
import { sendMessageFeishu } from "./send.js";
import * as fs from "fs/promises";
import * as path from "path";
import * as os from "os";

/**
 * 获取飞书访问令牌
 */
async function getFeishuAccessToken(
  appId: string,
  appSecret: string,
  ctx: FeishuWsContext
): Promise<string | null> {
  try {
    const response = await fetch("https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        app_id: appId,
        app_secret: appSecret,
      }),
    });

    const data = await response.json() as any;

    if (data.code !== 0) {
      ctx.log?.error?.(`[feishu] 获取访问令牌失败: ${data.code} ${data.msg}`);
      return null;
    }

    return data.tenant_access_token;
  } catch (err) {
    ctx.log?.error?.(`[feishu] 获取访问令牌异常: ${String(err)}`);
    return null;
  }
}

/**
 * 下载飞书图片并保存为临时文件
 * 注意：消息中的图片需要使用特定的API下载
 */
async function downloadFeishuImage(
  imageKey: string,
  messageId: string,
  appId: string,
  appSecret: string,
  ctx: FeishuWsContext
): Promise<string | null> {
  try {
    // 获取访问令牌
    const accessToken = await getFeishuAccessToken(appId, appSecret, ctx);
    if (!accessToken) {
      return null;
    }

    // 使用消息资源API下载图片
    // 参考：https://open.feishu.cn/document/server-docs/im-v1/message-resource/get
    const url = `https://open.feishu.cn/open-apis/im/v1/messages/${messageId}/resources/${imageKey}?type=image`;

    ctx.log?.info?.(`[feishu] 下载图片URL: ${url}`);

    const response = await fetch(url, {
      method: "GET",
      headers: {
        "Authorization": `Bearer ${accessToken}`,
      },
    });

    if (!response.ok) {
      ctx.log?.warn?.(`[feishu] 下载图片失败: ${imageKey} - ${response.status} ${response.statusText}`);
      const errorText = await response.text();
      ctx.log?.warn?.(`[feishu] 错误详情: ${errorText}`);
      return null;
    }

    // 检查Content-Type
    const contentType = response.headers.get("content-type");
    ctx.log?.info?.(`[feishu] 响应Content-Type: ${contentType}`);

    // 获取图片数据
    const arrayBuffer = await response.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    // 检查是否是JSON错误响应
    if (contentType?.includes("application/json")) {
      const text = buffer.toString("utf-8");
      ctx.log?.error?.(`[feishu] 下载返回JSON而非图片: ${text}`);
      return null;
    }

    // 检查文件大小
    if (buffer.length < 100) {
      ctx.log?.warn?.(`[feishu] 下载的文件太小 (${buffer.length} bytes)，可能不是有效图片`);
      const text = buffer.toString("utf-8");
      ctx.log?.warn?.(`[feishu] 内容: ${text}`);
      return null;
    }

    // 将图片保存为临时文件
    const tmpDir = os.tmpdir();
    const tmpFile = path.join(tmpDir, `feishu_${imageKey}.png`);
    await fs.writeFile(tmpFile, buffer);

    ctx.log?.info?.(`[feishu] 图片已保存: ${tmpFile} (${buffer.length} bytes)`);
    return tmpFile;
  } catch (err) {
    ctx.log?.error?.(`[feishu] 下载图片异常: ${imageKey} - ${String(err)}`);
    return null;
  }
}

export type FeishuWsContext = Pick<
  ChannelGatewayContext,
  "cfg" | "accountId" | "account" | "runtime" | "abortSignal" | "log" | "setStatus"
>;

type FeishuMessageEntry = {
  chatId: string;
  chatType: string;
  senderId: string;
  chatType?: string;
  text: string;
  messageId: string;
  messageType: string;
  rawContent: string;
  wasMentioned: boolean;
  imageKeys: string[];
};

/**
 * 处理飞书消息，调用 AI 并回复
 */
async function handleFeishuMessage(params: {
  chatId: string;
  chatType: string;
  senderId: string;
  chatType?: string;
  text: string;
  messageId: string;
  wasMentioned: boolean;
  imageKeys: string[];
  ctx: FeishuWsContext;
  core: PluginRuntime;
}): Promise<void> {
  const { chatId, chatType, senderId, text, messageId, wasMentioned, imageKeys, ctx, core } = params;

  // 1. 获取账户配置
  const account = ctx.account as {
    accountId: string;
    config: {
      appId?: string;
      appSecret?: string;
      dmPolicy?: string;
      allowFrom?: string[];
    };
  };

  // 2. dmPolicy 验证
  const dmPolicy = account.config.dmPolicy ?? "pairing";
  const configAllowFrom = account.config.allowFrom ?? [];
  
  // 读取存储的 allowFrom
  const storeAllowFrom = await core.channel.pairing
    .readAllowFromStore("feishu")
    .catch(() => []);
  
  const effectiveAllowFrom = Array.from(
    new Set([...configAllowFrom, ...storeAllowFrom])
  );

  // DM 策略检查
  if (dmPolicy === "disabled") {
    ctx.log?.debug?.(`[feishu] DM 被禁用，丢弃消息`);
    return;
  }

  if (dmPolicy !== "open") {
    const senderAllowed = effectiveAllowFrom.includes(senderId);
    if (!senderAllowed) {
      if (dmPolicy === "pairing") {
        // 发送配对请求
        try {
          const { code, created } = await core.channel.pairing.upsertPairingRequest({
            channel: "feishu",
            id: senderId,
            meta: { name: senderId },
          });

          if (created) {
            const pairingMsg = core.channel.pairing.buildPairingReply({
              channel: "feishu",
              idLine: `Your Feishu user id: ${senderId}`,
              code,
            });
            await sendMessageFeishu(`user:${senderId}`, pairingMsg, {
              cfg: ctx.cfg,
              accountId: account.accountId,
            });
          }
        } catch (err) {
          ctx.log?.error?.(`[feishu] 配对请求失败: ${String(err)}`);
        }
      }
      ctx.log?.debug?.(`[feishu] 发送者 ${senderId} 未授权，丢弃消息`);
      return;
    }
  }

  // 3. 判断是否为群聊

  // chat_type: "p2p" 表示私聊, "group" 表示群聊
  const isGroupChat = chatType === "group";
  const resolvedChatType = isGroupChat ? "group" : "direct";


  // 解析路由
  const route = core.channel.routing.resolveAgentRoute({
    cfg: ctx.cfg,
    channel: "feishu",
    accountId: account.accountId,
    peer: {
      kind: isGroupChat ? "group" : "dm",
      id: isGroupChat ? chatId : senderId,
    },
  });

  // 3.5. 下载图片（如果有）
  let messageBody = text;
  const imageFilePaths: string[] = [];

  if (imageKeys.length > 0) {
    ctx.log?.info?.(`[feishu] 开始下载 ${imageKeys.length} 张图片...`);

    const appId = account.config.appId;
    const appSecret = account.config.appSecret;

    if (appId && appSecret) {
      for (const imageKey of imageKeys) {
        const imagePath = await downloadFeishuImage(imageKey, messageId, appId, appSecret, ctx);
        if (imagePath) {
          imageFilePaths.push(imagePath);
          ctx.log?.info?.(`[feishu] 图片下载成功: ${imageKey} -> ${imagePath}`);
        }
      }
    }

    // 将图片路径添加到消息中
    if (imageFilePaths.length > 0) {
      const imageRefs = imageFilePaths.map((path, idx) =>
        `图片${idx + 1}: ${path}`
      ).join("\n");

      if (text.trim()) {
        messageBody = `${text}\n\n${imageRefs}`;
      } else {
        messageBody = imageRefs;
      }
    }
  }

  // 4. 构建 InboundContext
  const timestamp = Date.now();
  const sessionKey = `feishu:${account.accountId}:${chatId}`;
  const from = `feishu:${senderId}`;
  // 如果是群聊，回复到群；如果是私聊，回复给用户
  const to = isGroupChat ? chatId : `user:${senderId}`;

  const ctxPayload = core.channel.reply.finalizeInboundContext({
    Body: messageBody,
    RawBody: messageBody,
    CommandBody: messageBody,
    From: from,
    To: to,
    SessionKey: sessionKey,
    AccountId: route.accountId,

    ChatType: resolvedChatType as const,

    ConversationLabel: isGroupChat ? `飞书群聊 ${chatId}` : `飞书用户 ${senderId}`,
    SenderName: senderId,
    SenderId: senderId,
    Provider: "feishu" as const,
    Surface: "feishu" as const,
    MessageSid: messageId,
    Timestamp: timestamp,
    WasMentioned: wasMentioned,
    CommandAuthorized: true,
    OriginatingChannel: "feishu" as const,
    OriginatingTo: to,
  });

  // 5. 创建 ReplyDispatcher
  const tableMode = core.channel.text.resolveMarkdownTableMode(ctx.cfg);
  const textLimit = 4000; // 飞书单条消息限制

  const { dispatcher, replyOptions, markDispatchIdle } =
    core.channel.reply.createReplyDispatcherWithTyping({
      responsePrefix: undefined,
      humanDelay: core.channel.reply.resolveHumanDelayConfig(ctx.cfg, route.agentId),
      deliver: async (payload) => {
        const replyText = payload.text ?? "";
        const converted = core.channel.text.convertMarkdownTables(replyText, tableMode);
        const chunks = core.channel.text.chunkMarkdownText(converted, textLimit);

        for (const chunk of chunks) {
          await sendMessageFeishu(to, chunk, {
            cfg: ctx.cfg,
            accountId: account.accountId,
            replyToId: messageId,
          });
        }
      },
      onError: (err, info) => {
        ctx.log?.error?.(`[feishu] ${info.kind} reply failed: ${String(err)}`);
      },
    });

  // 6. 调用 AI 处理并发送回复
  ctx.log?.info?.(`[feishu] 调用 AI 处理消息...`);
  await core.channel.reply.dispatchReplyFromConfig({
    ctx: ctxPayload,
    cfg: ctx.cfg,
    dispatcher,
    replyOptions,
  });
  markDispatchIdle();
  ctx.log?.info?.(`[feishu] AI 处理完成`);
}

export async function startFeishuWs(ctx: FeishuWsContext): Promise<void> {
  const account = ctx.account as { config: { appId?: string; appSecret?: string } };
  const appId = account.config?.appId;
  const appSecret = account.config?.appSecret;

  if (!appId || !appSecret) {
    ctx.log?.warn?.("[feishu] 未配置 appId 或 appSecret，长连接不启动");
    return;
  }

  const baseConfig = { appId, appSecret };
  const wsClient = new Lark.WSClient({
    ...baseConfig,
    loggerLevel: Lark.LoggerLevel.info,
  });

  ctx.log?.info?.("[feishu] 正在启动长连接…");

  const onAbort = (): void => {
    try {
      wsClient.stop();
      ctx.log?.info?.("[feishu] 长连接已停止");
    } catch (err) {
      ctx.log?.error?.(`[feishu] 停止长连接失败: ${String(err)}`);
    }
    ctx.setStatus?.({ accountId: ctx.accountId, running: false });
  };

  if (ctx.abortSignal?.aborted) {
    onAbort();
    return;
  }
  ctx.abortSignal?.addEventListener?.("abort", onAbort);

  // 获取核心 runtime 功能
  const core = getFeishuRuntime();

  // 解析防抖时间
  const inboundDebounceMs = core.channel.debounce.resolveInboundDebounceMs({
    cfg: ctx.cfg,
    channel: "feishu",
  });

  ctx.log?.debug?.(`[feishu] 防抖时间: ${inboundDebounceMs}ms`);

  // 创建防抖器
  const inboundDebouncer = core.channel.debounce.createInboundDebouncer<FeishuMessageEntry>({
    debounceMs: inboundDebounceMs,
    buildKey: (entry) => `feishu:${ctx.accountId}:${entry.chatId}:${entry.senderId}`,
    shouldDebounce: (entry) => {
      if (!entry.text.trim()) return false;
      // 控制命令不防抖
      return !core.channel.text.hasControlCommand(entry.text, ctx.cfg);
    },
    onFlush: async (entries) => {
      const last = entries.at(-1);
      if (!last) return;

      const text =
        entries.length === 1
          ? last.text
          : entries
              .map((e) => e.text)
              .filter(Boolean)
              .join("\n");

      ctx.log?.info?.(
        `[feishu] 处理 ${entries.length} 条消息 chat=${last.chatId} from=${last.senderId} len=${text.length}`,
      );

      try {
        await handleFeishuMessage({
          chatId: last.chatId,
          chatType: last.chatType,
          senderId: last.senderId,
          text,
          messageId: last.messageId,
          wasMentioned: last.wasMentioned,
          imageKeys: last.imageKeys,
          ctx,
          core,
        });
      } catch (err) {
        ctx.log?.error?.(`[feishu] 消息处理失败: ${String(err)}`);
      }
    },
    onError: (err) => {
      ctx.log?.error?.(`[feishu] debounce flush 失败: ${String(err)}`);
    },
  });

  // 启动长连接
  wsClient
    .start({
      eventDispatcher: new Lark.EventDispatcher({}).register({
        "im.message.receive_v1": async (data: {
          message?: {
            chat_id?: string;
            chat_type?: string;
            message_id?: string;
            content?: string;
            message_type?: string;
            mentions?: Array<{ id?: { user_id?: string; open_id?: string }; key?: string; name?: string }>;
          };
          sender?: { sender_id?: { user_id?: string; open_id?: string }; sender_type?: string };
        }) => {
          const message = data?.message;
          const sender = data?.sender;
          if (!message || !sender) {
            ctx.log?.warn?.("[feishu] 消息缺少 message 或 sender");
            return;
          }

          const chatId = message.chat_id ?? "";
          const chatType = message.chat_type ?? "";
          const senderId = sender.sender_id?.user_id ?? sender.sender_id?.open_id ?? "";
          const messageId = message.message_id ?? "";
          const messageType = message.message_type ?? "";
          const rawContent = message.content ?? "";
          const mentions = message.mentions ?? [];

          // 调试：记录 mentions 信息
          if (mentions.length > 0) {
            ctx.log?.info?.(`[feishu] mentions 数组: ${JSON.stringify(mentions)}`);
          } else {
            ctx.log?.debug?.(`[feishu] mentions 数组为空`);
          }

          let text = "";
          const imageKeys: string[] = [];
          let hasAtBot = false; // 是否@了机器人

          try {
            const content = JSON.parse(rawContent);

            if (messageType === "text") {
              // 纯文本消息
              text = content.text ?? "";
            } else if (messageType === "post") {
              // 富文本消息（可能包含图片和文字）
              // post 消息格式: { "zh_cn": { "title": "", "content": [[{"tag": "text", "text": "..."}]] } }
              const postContent = content.zh_cn || content.en_us || content;
              if (postContent && postContent.content) {
                // 提取所有文本和图片内容，并检查是否有@
                const textParts: string[] = [];
                for (const line of postContent.content) {
                  if (Array.isArray(line)) {
                    for (const element of line) {
                      if (element.tag === "text" && element.text) {
                        textParts.push(element.text);
                      } else if (element.tag === "img" && element.image_key) {
                        imageKeys.push(element.image_key);
                        // 不在文本中添加图片标记，图片会在后续处理中添加
                      } else if (element.tag === "at") {
                        // 检测到@
                        hasAtBot = true;
                        ctx.log?.info?.(`[feishu] 检测到@ user_id=${element.user_id}`);
                      }
                    }
                  }
                }
                text = textParts.join(" ");
              }
            } else if (messageType === "image") {
              // 纯图片消息
              const imageKey = content.image_key ?? "";
              if (imageKey) {
                imageKeys.push(imageKey);
                text = ""; // 纯图片消息，文本为空
              }
            } else {
              // 其他类型消息（如文件等）暂不处理
              ctx.log?.debug?.(
                `[feishu] 忽略不支持的消息类型 type=${messageType} chat=${chatId} from=${senderId}`,
              );
              return;
            }
          } catch (err) {
            ctx.log?.warn?.(`[feishu] 解析消息内容失败: ${String(err)}`);
            text = rawContent;
          }

          // 如果没有文本内容且没有图片，忽略消息
          if (!text.trim() && imageKeys.length === 0) {
            ctx.log?.debug?.(
              `[feishu] 忽略空消息 type=${messageType} chat=${chatId} from=${senderId}`,
            );
            return;
          }

          // 记录图片信息
          if (imageKeys.length > 0) {
            ctx.log?.info?.(
              `[feishu] 消息包含 ${imageKeys.length} 张图片: ${imageKeys.join(", ")}`,
            );
          }

          // 判断是否为群聊
          // chat_type: "p2p" 表示私聊, "group" 表示群聊
          const isGroupChat = chatType === "group";

          // 检查机器人是否被@
          // 优先使用从消息内容中提取的@信息，其次使用mentions数组
          const wasMentioned = hasAtBot || mentions.length > 0;

          // 在群聊中，如果机器人没有被@，则忽略消息
          if (isGroupChat && !wasMentioned) {
            ctx.log?.debug?.(
              `[feishu] 群聊消息未@机器人，忽略 chat=${chatId} chatType=${chatType} from=${senderId}`,
            );
            return;
          }

          ctx.log?.info?.(
            `[feishu] 收到消息 chat=${chatId} chatType=${chatType} from=${senderId} type=${messageType} mentioned=${wasMentioned} len=${text.length}`,
          );

          try {
            await inboundDebouncer.enqueue({
              chatId,
              chatType,
              senderId,
              text,
              messageId,
              messageType,
              rawContent,
              wasMentioned,
              imageKeys,
            });
          } catch (err) {
            ctx.log?.error?.(`[feishu] 入站投递失败: ${String(err)}`);
          }
        },
      }),
    })
    .then(() => {
      ctx.log?.info?.("[feishu] 长连接已连接");
      ctx.setStatus?.({ accountId: ctx.accountId, running: true, lastError: null });
    })
    .catch((err: unknown) => {
      ctx.log?.error?.(`[feishu] 长连接启动失败: ${String(err)}`);
      ctx.setStatus?.({ accountId: ctx.accountId, running: false, lastError: String(err) });
      throw err;
    });

  // 等待 abort，否则 startAccount 会一直挂起（长连接保持）
  await new Promise<void>((resolve) => {
    if (ctx.abortSignal?.aborted) {
      resolve();
      return;
    }
    ctx.abortSignal?.addEventListener?.("abort", () => resolve());
  });
  onAbort();
}
