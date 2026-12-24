# ممیزی امکان‌پذیری TCP خروجی در معماری WebSocket

تاریخ بررسی: 2026-12-09

## هدف و دامنه

این سند امکان استفاده از WebSocket ورودی در Cloudflare Workers و ایجاد TCP socket خروجی با `cloudflare:sockets` را برای مسیر آزمایشی VIRAN بررسی می‌کند. این ممیزی مجوز Deploy، ایجاد منبع Cloudflare یا فعال‌سازی مسیر عمومی نیست.

## نتیجه

**از نظر API، مسیر WebSocket ورودی به Worker و TCP خروجی از Worker قابل پیاده‌سازی است؛ اما عملکرد واقعی، دسترسی مقصدها و کیفیت شبکه هنوز در Edge واقعی آزمایش نشده‌اند.**

این مسیر به Spectrum نیاز ندارد، چون اتصال ورودی از نوع HTTP WebSocket Upgrade است و در `fetch()` پردازش می‌شود. `connect()` handler ورودی TCP مسیر دیگری است و انتشار عمومی آن از طریق Spectrum انجام می‌شود؛ Spectrum در این طرح استفاده نمی‌شود.

## مسیر داده موردنظر

1. کلاینت به endpoint HTTPS Worker درخواست WebSocket Upgrade می‌فرستد.
2. Worker درخواست را احراز هویت و مقصد را طبق Destination Policy بررسی می‌کند.
3. Worker با `connect()` از `cloudflare:sockets` به مقصد TCP عمومی مجاز متصل می‌شود.
4. داده‌ها در دو جهت بین WebSocket و TCP socket منتقل می‌شوند.
5. قطع اتصال، خطا، پایان نیمه‌اتصال و بسته‌شدن upstream باید با مدیریت صریح streamها و socketها رسیدگی شود.
6. اندازه‌گیری مصرف و گزارش نهایی Watermark باید مستقل و قابل اثبات باشد؛ هنوز در این مرحله پیاده‌سازی نشده است.

## محدودیت‌ها و ملاحظات رسمی

- Workers TCP Sockets API برای اتصال TCP خروجی مستند شده است.
- اتصال TCP خروجی به IP rangeهای Cloudflare مسدود است. اتصال به loopback و شبکه‌های خصوصی نیز مجاز نیست.
- socket باید در handler ساخته شود، نه در scope سراسری.
- بازکردن socket خروجی در مرحله برقراری اتصال و انتظار برای response headers در محدودیت شش اتصال همزمان هر invocation محاسبه می‌شود. پس از دریافت response headers، آن اتصال دیگر جزو این شمارش اولیه نیست؛ بنابراین عدد شش را نباید سقف کل socketهای باز در طول session تلقی کرد.
- سقف پلن Free برای Worker شامل 100,000 درخواست در روز و 10 ms CPU time برای هر invocation است.
- ایجاد WebSocket ورودی یک درخواست Upgrade محسوب می‌شود؛ پیام‌های WebSocket عبوری از Worker درخواست جداگانه محسوب نمی‌شوند.
- برای درخواست‌های HTTP/HTTPS معمولی به مقصدهای پورت 80 و 443، Cloudflare استفاده از Fetch API را توصیه می‌کند. این توصیه به‌تنهایی اثبات نمی‌کند که همه سناریوهای تونل خام TCP روی این پورت‌ها مجاز یا پایدارند؛ باید رفتار واقعی بررسی شود.
- این API به‌تنهایی تضمین‌کننده DNS امن، جلوگیری از DNS rebinding، کیفیت مسیر، پایداری اتصال طولانی یا امکان دسترسی به تمام مقصدهای اینترنت نیست.

## محدودیت‌های WebSocket برای Relay باینری

مستند رسمی Workers WebSocket API چند نکته مهم برای طراحی relay دارد:

- API رویدادمحور است؛ داده ورودی از event نوع `message` دریافت می‌شود، نه از یک `ReadableStream` استاندارد.
- هر پیام ورودی قبل از dispatch شدن به event به‌طور کامل buffer می‌شود.
- اندازه هر WebSocket message دریافتی حداکثر 32 MiB است؛ پیام بزرگ‌تر باعث بسته‌شدن خودکار اتصال با کد 1009 می‌شود.
- نوع داده باینری باید صریحاً روی `arraybuffer` تنظیم شود تا وابسته به compatibility flag و مقدار پیش‌فرض runtime نباشیم.
- `send()` پس از شروع Close ممکن است خطا بدهد و پس از شکست اتصال ممکن است داده را بی‌صدا دور بیندازد؛ برگشت بدون خطا تضمین تحویل نیست.
- برای هماهنگ‌کردن close در دو سمت proxy باید `accept({ allowHalfOpen: true })` استفاده شود و کدهای Close غیرقابل‌ارسال مانند 1005 و 1006 عیناً forward نشوند.

### پیامد معماری

WebSocket API به‌صورت مستقیم معادل یک stream دوطرفه با backpressure قابل‌اعتماد نیست. پیاده‌سازی relay نباید هر پیام را بدون سقف در صف نگه دارد. پیش از کدنویسی باید سیاست bounded queue، سقف اندازه پیام، رفتار در فشار بیش از ظرفیت، و سیاست بستن هر دو سمت تعریف و تست شود. نبود تضمین تحویل در `send()` نیز یعنی موفقیت accounting نباید صرفاً بر مبنای فراخوانی موفق `send()` استوار باشد.

در نتیجه، مرحله بعد ابتدا طراحی و تست یک bridge محدود و قابل‌بستن است؛ نه اتصال مستقیم WebSocket به TCP با دو حلقه نامحدود.

## تمایز مسیرهای ورودی

| روش | نیاز به Spectrum | تصمیم VIRAN |
|---|---:|---|
| HTTPS + WebSocket Upgrade در `fetch()` | خیر | مسیر آزمایشی انتخاب‌شده |
| ورودی TCP خام با `connect()` handler | برای انتشار عمومی از طریق Spectrum | خارج از دامنه فعلی |

## آزمایش‌های لازم پیش از پذیرش Data Plane

### DP-2A — بررسی API و lifecycle در Worker Runtime

- ساخت socket فقط داخل handler.
- بررسی resolve شدن `opened` و خطاهای اتصال.
- انتقال داده در هر دو جهت با streamهای محدودشده و backpressure.
- مدیریت close، error، abort و half-close.
- اطمینان از بسته‌شدن هر دو سمت در تمام مسیرهای خروج.
- جلوگیری از نشت socket و listener پس از قطع WebSocket.

این تست‌های Runtime با mock یا socket محلی فقط رفتار کد را می‌سنجند؛ دسترسی واقعی Edge به مقصد اینترنت را ثابت نمی‌کنند.

### DP-2B — آزمون Edge واقعی

فقط پس از تأیید جداگانه کاربر برای Deploy آزمایشی و ایجاد endpoint کنترل‌شده:

- اتصال به TCP echo endpoint تحت کنترل پروژه، روی مقصد و پورتی که خارج از Cloudflare باشد.
- بررسی رفت‌وبرگشت بایت‌ها، تأخیر، قطع اتصال، نیمه‌بستن، timeout و خطا.
- آزمون مقصد مجاز و مقصدهای مسدود، بدون اسکن شبکه یا آزمون مقصدهای ناشناس.
- بررسی مصرف CPU، درخواست‌ها، مدت session و تعداد socketها.
- تکرار از شبکه‌های ثابت و موبایل و در زمان‌های متفاوت.
- نباید از این نتیجه ادعای کیفیت عمومی ساخت؛ برای چنین ادعایی نمونه‌گیری چندروزه و چند ISP لازم است.

## معیار پذیرش

DP-2 فقط وقتی موفق است که:
1. تست‌های Runtime تمام lifecycleهای تعریف‌شده را پوشش دهند.
2. آزمون Edge واقعی با endpoint کنترل‌شده موفق باشد.
3. هیچ socket یا stream رهاشده‌ای در مسیرهای خطا باقی نماند.
4. محدودیت‌های مقصد و سقف‌های Free در عمل ثبت و رعایت شوند.
5. گزارش مصرف با داده‌های ارسال و دریافت endpoint آزمایشی تطبیق داشته باشد.

## وضعیت فعلی

- WebSocket Upgrade primitive: تست Worker Runtime موفق.
- WebSocket به TCP relay: پیاده‌سازی نشده.
- TCP egress در Edge واقعی: آزمایش نشده.
- احراز هویت VLESS، DNS امن، usage producer و Final Watermark: پیاده‌سازی نشده.
- Deploy، تغییر منابع Cloudflare، افزودن binding یا secret: انجام نشده و تا مجوز جداگانه کاربر ممنوع است.

## منابع رسمی

- https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/
- https://developers.cloudflare.com/workers/platform/limits/
- https://developers.cloudflare.com/workers/platform/pricing/
- https://developers.cloudflare.com/workers/runtime-apis/handlers/connect/
