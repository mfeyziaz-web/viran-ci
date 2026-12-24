# Stage B — Durable Object مستقل Connection Coordinator

**وضعیت:** پیاده‌سازی آزمایشی در شاخه Draft؛ هنوز برای ترافیک مشتری یا محیط عملیاتی متصل نیست.

## هویت و مرزبندی

- هویت canonical برای نام‌گذاری Durable Object همان شناسه داخلی \`workers.id\` در D1 است.
- از \`worker_name\`، نام Cloudflare Worker، URL، شناسه حساب Cloudflare یا ورودی مشتری برای ساخت شناسه DO استفاده نمی‌شود.
- هر Worker داخلی یک DO مستقل دارد؛ نام DO از همان شناسه canonical ساخته می‌شود.
- \`coordinator_meta\` هویت Worker را در storage تثبیت می‌کند و ناسازگاری در بازیابی باعث fail-closed می‌شود.

## ذخیره‌سازی و اتمیک بودن

- داده اتصال در جدول SQLite مستقل و نرمال‌شده نگهداری می‌شود.
- رسید فرمان شامل command ID، نوع، payload hash، connection ID و snapshot نتیجه اصلی ذخیره می‌شود.
- خواندن وضعیت، اجرای state machine خالص، ثبت رکورد اتصال و ثبت receipt در یک \`transactionSync\` انجام می‌شود؛ هیچ \`await\` داخل تراکنش وجود ندارد.
- retry با همان command ID و payload همان نتیجه قبلی را بازمی‌گرداند؛ استفاده مجدد از command ID با payload/type متفاوت conflict است.
- فقط فرمان confirm-close همراه مدرک پایان Relay وضعیت را به closed می‌رساند و slot را آزاد می‌کند.
- \`getStatus\` فقط خواندنی است و تعداد کل و occupied را از رکوردهای پایدار محاسبه می‌کند.

## سیاست‌های صریح Stage B

- هیچ سقف اتصال یا ظرفیت فنی در این مرحله اعمال یا ادعا نمی‌شود. \`concurrent_session_slots\` تا اثبات عملیاتی همچنان telemetry-only است.
- command receipts فعلاً append-only هستند و حذف خودکار ندارند. این انتخاب برای حفظ idempotency است؛ رشد storage یک محدودیت شناخته‌شده است و پیش از اتصال عملیاتی باید retention horizon و سیاست compaction جداگانه طراحی و آزموده شود.
- در هر transition رکوردهای اتصال برای بازسازی مدل خوانده می‌شوند. این پیاده‌سازی مبنای صحت و تست است، نه ادعای مقیاس‌پذیری نهایی؛ بهینه‌سازی query/index و آزمون بار در گام مستقل لازم است.
- هیچ lease expiry، heartbeat loss یا revoke به‌تنهایی slot را آزاد نمی‌کند.

## پیکربندی و دامنه تغییر

- Binding و migration این کلاس فقط زیر \`env.test\` در \`wrangler.jsonc\` اضافه شده‌اند.
- کلاس export شده تا Vitest بتواند آن را instantiate کند؛ هیچ binding در محیط پیش‌فرض/production اضافه نشده است.
- هیچ route عمومی، Relay، Saga، Quota Ledger اتصال، D1 migration، secret، webhook، cron، Worker واقعی، namespace عملیاتی یا منبع Cloudflare ایجاد/تغییر نشده است.
- deploy همچنان به‌صورت صریح مسدود است.

## آزمون‌های Stage B

- persistence و شمارش occupied؛
- دو فراخوانی هم‌زمان با command ID یکسان و deduplication؛
- eviction و فعال‌سازی مجدد DO و بازیابی رکورد/receipt؛
- آزادسازی slot فقط پس از close evidence؛
- جداسازی داده دو Worker؛
- typecheck و کل مجموعه CI اجباری.

## خروجی و محدودیت

این مرحله فقط primitive پایدار و قابل آزمون را فراهم می‌کند. هنوز مسیر واقعی احراز هویت، اتصال به Quota Ledger، Relay و پذیرش payload ساخته نشده است؛ بنابراین این کلاس به‌تنهایی سرویس اتصال مشتری را فعال نمی‌کند.


## Stage C prerequisite: pre-Relay pending abort

The lifecycle model and SQLite-backed test Durable Object now support a terminal `aborted` state distinct from `closed`:
- Only a `pending` reservation may be aborted.
- The transition requires a unique abort evidence ID, matching fencing token, and the explicit internal assertion `relayHandoff: "not_started"`.
- Aborted records do not occupy a connection slot; they remain persisted for audit and idempotent retry.
- Aborted records never carry Relay close evidence and cannot be mistaken for a confirmed Relay close.
- The handoff assertion is not cryptographic proof. The method must remain behind a trusted, non-public orchestration boundary; no public route or production binding exists.
- Active, closing, uncertain, revoked, or closed connections cannot use this compensation path.
