# وضعیت پیاده‌سازی Runtime مربوط به Worker Failover

**شاخه:** `develop`  
**ماژول:** `src/services/worker-failover.ts`  
**نوع اجرا:** محلی/آزمایشی؛ بدون Deploy

## ورودی سرویس

تابع `requestWorkerFailover(env, input)` از این داده‌ها استفاده می‌کند:

- `subscriptionId` و `failedAssignmentId`: اتصال دقیق درخواست به اشتراک و Assignment مبدأ.
- `idempotencyKey`: کلید ثابت برای retry همان درخواست منطقی.
- `reasonCode`: علت ثبت‌شده برای Failover.
- `requestedAt`: زمان UTC بر حسب Unix milliseconds.
- `freshness`: سه آستانه اجباری و قابل‌تنظیم بر حسب milliseconds برای heartbeat، بررسی سرویس و آخرین موفقیت سرویس.

آستانه سلامت پیش‌فرض در کد ساخته نشده است؛ فراخواننده باید مقادیر سیاست مصوب محیط را صریحاً ارائه کند.

## انتخاب Worker مقصد

نامزد فقط وقتی پذیرفته می‌شود که:

1. Worker و حساب Cloudflare هر دو `active` باشند.
2. heartbeat، service check و service success همگی در بازه تازگی ورودی باشند.
3. شمارنده شکست متوالی heartbeat و service هر دو صفر باشد.
4. برای تک‌تک منابع Assignment مبدأ، Pool مقصد با همان `resource_type`، `unit`، `accounting_mode` و همان scope (سطح Worker یا سطح Account) وجود داشته باشد.
5. ظرفیت عملیاتی Pool معلوم، Pool غیر-over-capacity و headroom کافی باشد.

برای جلوگیری از مخلوط‌شدن دو نوع ظرفیت، Pool سطح Worker فقط با Pool سطح Worker و Pool سطح Account فقط با Pool سطح Account جایگزین می‌شود. اگر مبدأ هر دو scope را برای منابع جداگانه داشته باشد، هر دو باید در مقصد نیز رزرو شوند.

### روش محاسبه مقدار انتقال

- `measured`: مقدار باقی‌مانده برابر `requested_amount - consumed_amount` است.
- `commitment`: مقدار کامل `requested_amount` منتقل می‌شود؛ در این مدل مصرف اندازه‌گیری‌شده وجود ندارد.

### رتبه‌بندی

تاریخ آخرین موفقیت و بررسی سرویس، سپس کمترین headroom نسبی بین منابع، و در نهایت تعداد Assignmentهای فعال حساب به‌عنوان معیار ثانویه استفاده می‌شود.

**محدودیت مهم:** این رتبه‌بندی کیفیت تاریخی یا latency واقعی نیست؛ فقط یک proxy مبتنی بر تازگی شواهد سلامت است. Schema هنوز تاریخچه پنجره‌ای latency و success-rate را ندارد. جزئیات Candidate صریحاً `freshness_proxy_not_historical_quality` را ثبت می‌کند.

## مرز اتمیک

تمام تغییرات اصلی در یک `DB.batch([...])` اجرا می‌شوند:

1. ثبت Decision و Candidateها.
2. ساخت Assignment مقصد در حالت `provisioning`.
3. ساخت Reservation و Itemها.
4. درج رویداد reserve برای تمام منابع؛ برای Poolهای `commitment` رویداد commit هم ثبت می‌شود.
5. تبدیل Reservation به `committed`.
6. در صورت فعال یا draining بودن مبدأ، terminal کردن آن تا Trigger آزادسازی ظرفیت قدیمی اجرا شود.
7. فعال‌کردن Assignment مقصد.

Triggerهای D1 دوباره سلامت وضعیت Worker، ظرفیت معلوم و headroom را هنگام ثبت reserve کنترل می‌کنند. Trigger فعال‌سازی نیز Decision، Reservation و accounting واقعی Itemها را بررسی می‌کند.

هیچ تراکنش دستی `BEGIN/COMMIT/ROLLBACK` استفاده نمی‌شود.

## Idempotency و رقابت

شناسه Decision، Assignment، Reservation، Item و رویدادها از کلید idempotency به‌صورت قطعی ساخته می‌شوند. در retry، Decision قبلی خوانده و نتیجه reconcile می‌شود. اگر نامزد در فاصله انتخاب تا batch از سلامت یا ظرفیت لازم خارج شود، سرویس وضعیتش را دوباره می‌خواند و سراغ نامزد بعدی می‌رود. خطاهای غیرقابل‌توضیح پنهان نمی‌شوند.

قید یکتای Assignment فعال برای هر Subscription همچنان محافظ نهایی در برابر دو فعال‌سازی هم‌زمان است. آزمون فعلی اجرای موازی واقعی روی D1 راه‌دور نیست.

## Outbox اعلان مدیریتی

صف مستقل `worker_failover_outbox` برای دو رویداد `worker.failover.completed` و `worker.failover.no_candidate` اضافه شده است. این صف از Outbox سفارش‌ها جداست و فقط شناسه‌های داخلی، کد علت و اطلاعات لازم برای گزارش مدیر را نگه می‌دارد؛ اطلاعات هویتی مشتری یا توکن Cloudflare در payload قرار نمی‌گیرد.

- رویداد موفقیت یا نبود مقصد، هم‌زمان با ثبت Decision و تغییر Assignment در همان تراکنش اتمیک درج می‌شود.
- Dispatcher هر بار یک رویداد را با lease و lock token اختصاصی claim می‌کند.
- lease منقضی‌شده قابل reclaim است؛ هر claim تعداد تلاش را افزایش می‌دهد.
- خطا با backoff نمایی محدودشده retry می‌شود و پس از سقف تلاش به وضعیت `dead` می‌رود.
- تحویل فقط با lock token همان claim تأیید می‌شود؛ رویدادهای تحویل‌شده و تاریخچه آن‌ها حذف‌پذیر نیستند.
- مدل تحویل **at-least-once** است، نه exactly-once. اگر پیام بیرونی ارسال شود و پردازش قبل از تأیید DB متوقف شود، ممکن است ارسال تکرار شود؛ کلید idempotency پایدار به Adapter تحویل داده می‌شود.

آداپتور ارسال به Telegram Bot API پیام فارسی برای موفقیت یا نبود مقصد می‌سازد و برای هر گیرنده مجاز `sendMessage` را فراخوانی می‌کند. Dispatcher یکپارچه در `src/services/worker-failover-notification-dispatcher.ts` ابتدا Secret را بررسی می‌کند، گیرندگان را از RBAC می‌خواند و فقط پس از آن صف را claim می‌کند؛ در نبود Secret یا گیرنده، رویداد دست‌نخورده باقی می‌ماند. پردازش هر نوبت حداکثر ۱۰ رویداد است و مقدار قابل تنظیم و محدود به ۵۰ است. تست‌ها از fetch ساختگی استفاده می‌کنند؛ بنابراین هیچ پیام واقعی تلگرامی ارسال نشده است.

## استخراج گیرندگان اعلان از RBAC

ماژول `src/services/worker-failover-notification-recipients.ts` گیرندگان را از مسیر مجوز استخراج می‌کند، نه با فرض‌کردن کد نقش مدیر:

- مجوز لازم: `worker.failover.notify`.
- کاربر باید `users.status = 'active'` داشته باشد.
- هویت باید از نوع `telegram` باشد؛ مقدار `provider_user_id` به‌عنوان chat ID استفاده می‌شود.
- حداقل یک انتساب نقش باید لغو نشده و در زمان ارزیابی منقضی نشده باشد.
- نقش باید مجوز اعلان را از طریق `role_permissions` داشته باشد.
- شناسه‌های تکراری حذف و فقط مقادیر عددی معتبر پذیرفته می‌شوند.

مجوز `worker.failover.notify` اکنون در انتهای Schema یکپارچهٔ مالی/تجاری به‌عنوان permission seed ثبت شده و آزمون Python وجود آن را کنترل می‌کند. migration مستقل `0002_notification_rbac_test.sql` نیز جدول‌های حداقلی RBAC را فقط برای Miniflare ایجاد می‌کند؛ این fixture به‌معنای اعمال migration روی D1 راه‌دور یا Production نیست.

**گام عملیاتی هنوز باز است:** مجوز در Schema draft ثبت شده، اما هنوز به هیچ نقش مدیریتی اختصاص داده نشده است. اعطای آن باید هنگام راه‌اندازی مدیر اولیه و با تأیید صریح انجام شود. همچنین Secret توکن ربات باید در محیط Production تنظیم شود. تابع `scheduled()` در `src/index.ts` اکنون Dispatcher را با `ctx.waitUntil` اجرا می‌کند، اما در صورت نبود DB یا Secret فوراً و بدون Claim خارج می‌شود. هیچ Cron expression در `wrangler.jsonc` تعریف نشده است؛ بنابراین handler فعلاً غیرفعال می‌ماند. تا وقتی D1 Production، مجوز و Secret به‌طور مستقل آماده نشده‌اند، زمان‌بندی Cron و ارسال واقعی عمداً فعال نمی‌شوند.

## آنچه هنوز پیاده‌سازی نشده است

- فعال‌سازی Cron در محیط Production پس از آماده‌شدن D1، Secret و انتساب مجوز RBAC؛ handler زمان‌بندی‌شده پیاده‌سازی شده ولی عمداً trigger ندارد.
- ساخت/پیکربندی واقعی سرویس مشتری روی Worker مقصد.
- تحویل کانفیگ به Telegram و تأیید تحویل.
- تزریق امن Secret توکن ربات، استخراج گیرندگان از نقش‌های مدیریتی، اتصال Dispatcher به endpoint/زمان‌بند و آزمون تحویل واقعی در محیط مجزا.
- Telemetry تاریخی latency و success-rate برای رتبه‌بندی کیفیت واقعی.
- آزمون رقابت هم‌زمان روی D1 راه‌دور و سناریوهای timeout واقعی.

این ماژول به‌تنهایی مجوز Deploy یا دسترسی به حساب Cloudflare را ایجاد نمی‌کند. Binding فعلی فقط در محیط تست محلی تنظیم شده است؛ هیچ Worker یا منبع قدیمی Cloudflare تغییر داده نشده است.
