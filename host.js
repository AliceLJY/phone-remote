// 监听地址：默认只听本机；要给手机用，显式传 HOST=0.0.0.0 或 Tailscale IP。
// 单独成文件是为了测试能不起服务就断言默认值。
const resolveHost = (env) => env.HOST || "127.0.0.1";
module.exports = { resolveHost };
