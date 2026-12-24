# قرارداد TCP Socket Opener مبتنی بر Destination Policy

تاریخ: 2026-12-09

## هدف

این مرحله یک opener محدود برای API خروجی TCP در Cloudflare Workers تعریف می‌کند. ورودی خام ابتدا با `evaluateTcpDestination` بررسی می‌شود؛ فقط نتیجه مجاز به `connect()` می‌رسد.

## سیاست فعلی

- فقط IP literal معتبر؛ hostname رد می‌شود، چون resolver امن و IP pinning هنوز وجود ندارد.
- فقط پورت‌های 80 و 443.
- آدرس‌های خصوصی، loopback، link-local، special-use و محدوده‌های deny شده رد می‌شوند.
- آدرس canonical تولیدشده از Policy به API اتصال داده می‌شود؛ ورودی خام دوباره استفاده نمی‌شود.
- `secureTransport: "off"` صریح است؛ در این مسیر TCP خام برقرار می‌شود و TLS مقصد، اگر لازم باشد، باید در لایه پروتکل روی همین جریان برقرار شود.
- `allowHalfOpen: false` با رفتار فعلی bridge هماهنگ است؛ bridge فعلاً EOF را به خاتمه کامل تبدیل می‌کند.
- موفقیت فقط پس از resolve شدن `socket.opened` گزارش می‌شود.
- اگر `opened` رد شود، socket بسته می‌شود و خطا به caller برمی‌گردد.

## مرز مسئولیت

این opener:
- احراز هویت کاربر یا VLESS را انجام نمی‌دهد؛
- از ورودی کاربر به‌تنهایی مجوز ایجاد socket صادر نمی‌کند؛
- hostname را resolve نمی‌کند؛
- هیچ route یا endpoint عمومی ایجاد نمی‌کند؛
- usage accounting یا Watermark تولید نمی‌کند.

Caller باید قبل از آن هویت و اعتبار اشتراک را بررسی کرده باشد. تا زمان تکمیل مسیر auth و VLESS parsing، این adapter نباید به `src/index.ts` متصل شود.

## محدودیت‌ها

Cloudflare مستند کرده که `connect()` از `cloudflare:sockets` یک Socket با ReadableStream و WritableStream می‌دهد؛ `opened` نتیجه برقراری اتصال را مشخص می‌کند و `close()` هر دو سمت stream را می‌بندد. اتصال خروجی به IP rangeهای Cloudflare و آدرس‌های خصوصی/localhost مسدود است. ساخت socket باید در handler انجام شود، نه در scope سراسری.

استفاده از raw TCP برای مقصدهای 80/443 هنوز به معنی تأیید همه کاربردهای HTTP/HTTPS نیست؛ مستندات Cloudflare برای درخواست‌های HTTP/HTTPS معمولی Fetch API را توصیه می‌کنند. این مسیر تونل آزمایشی است و باید در Edge واقعی جداگانه بررسی شود.

## تست‌های پذیرش

- مقصد خصوصی و hostname پیش از فراخوانی connector رد شود.
- فقط IP canonical و پورت مجاز به connector برسد.
- گزینه‌های socket صریح و مطابق lifecycle فعلی باشند.
- opener تا resolve شدن `opened` موفقیت اعلام نکند.
- در شکست اتصال، socket بسته و خطا منتشر شود.

Vitest و Worker Runtime فقط قرارداد و مسیر کد را می‌سنجند؛ دسترسی واقعی Edge به مقصد TCP، کیفیت شبکه و امکان سرویس‌دهی پایدار روی پلن Free هنوز اثبات نشده‌اند.

## منابع رسمی

- https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/
- https://developers.cloudflare.com/workers/runtime-apis/handlers/connect/
