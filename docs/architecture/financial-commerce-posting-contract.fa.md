# قرارداد Posting خرید، بازپرداخت و Outbox در VIRAN

**وضعیت:** پیش‌نویس طراحی برای بازبینی کاربر؛ تصمیم نهایی یا Migration نیست  
**شاخه:** develop  
**تاریخ:** 2026-12-04  
**دامنه:** پرداخت کیف پول، اتصال دفترکل به Order، بازپرداخت کامل و تحویل قابل‌بازیابی فرمان Provisioning

## 1. اصول غیرقابل‌نقض

1. دفترکل دوطرفه و append-only منبع حقیقت مالی است؛ مانده Wallet فقط Projection است.
2. مبلغ‌ها INTEGER در IRR هستند؛ نمایش به مشتری تومان است.
3. یک خرید موفق برای هر Order فقط یک بار برداشت می‌شود.
4. تکرار همان درخواست با همان idempotency key و همان request hash باید نتیجه قبلی را برگرداند؛ همان کلید با hash متفاوت Conflict است.
5. ساخت سرویس در Cloudflare هرگز داخل تراکنش دیتابیس اجرا نمی‌شود.
6. پرداخت، تغییر وضعیت Order به paid و ایجاد Outbox Event در یک تراکنش D1 واحد انجام می‌شوند.
7. timeout خارجی به معنی شکست قطعی نیست؛ ابتدا reconciliation.
8. بازپرداخت کامل فقط پس از اثبات قطعی عدم ایجاد سرویس مجاز است. ابهام خارجی، مجوز refund نیست.
9. هیچ secret، Cloudflare token، credential یا داده بانکی خام در Outbox و Audit قرار نمی‌گیرد.

## 2. قرارداد خرید از Wallet

### 2.1 پیش‌شرط‌ها

- Order با وضعیت `pending_payment` وجود دارد.
- Order متعلق به همان کاربری است که درخواست خرید را فرستاده است.
- ارز Order برابر IRR و مبلغ کل غیرمنفی و در محدوده safe integer است.
- Wallet متعلق به همان Customer، فعال و دارای موجودی کافی است.
- مجموع `order_items.line_total_irr` برابر `orders.subtotal_irr` است؛ تخفیف در سطح Order اعمال می‌شود و `total_irr = subtotal_irr - discount_irr`.
- سفارش یک آیتم اشتراک در MVP دارد؛ هر Order حداکثر یک خرید اولیه موفق خواهد داشت.

### 2.2 سند مالی purchase_debit

- `ledger_transactions.transaction_type = 'purchase_debit'`
- `reference_type = 'order'` و `reference_id = orders.id` اجباری است.
- `actor_type = 'customer'` و `actor_user_id = orders.customer_user_id`.
- خالص اثر سند بر Ledger Account کیف پول مشتری باید دقیقاً `-orders.total_irr` باشد.
- در این سند هیچ Entry اعتباری روی همان Wallet و هیچ اثر روی Wallet مشتری دیگر مجاز نیست.
- طرف مقابل سند، حساب سیستمی تعهد خدمت/درآمد انتقالی است؛ این طراحی به‌تنهایی سیاست شناسایی درآمد یا مالیات را تعیین نمی‌کند.
- برای هر Order حداکثر یک `purchase_debit` وجود داشته باشد؛ قید یکتا بر `(reference_type, reference_id)` برای نوع `purchase_debit`.
- سند فقط با قواعد عمومی Posting و قواعد اختصاصی بالا از draft به posted می‌رود.

### 2.3 تراکنش اتمیک خرید

یک D1 `batch` باید این مراحل را به‌صورت یک واحد اتمیک انجام دهد:

1. درج/یافتن تراکنش Draft با idempotency key و request hash.
2. درج Entryهای Debit/Credit سند.
3. Posting سند؛ Trigger موجود موجودی کافی و توازن سند را بررسی و Projection Wallet را به‌روزرسانی می‌کند.
4. انتقال Order از `pending_payment` به `paid` با guarded transition؛ Trigger باید وجود سند posted از نوع `purchase_debit` با مرجع همان Order، مشتری و مبلغ صحیح را کنترل کند.
5. تغییر وضعیت Order به `paid`، Trigger دیتابیس دقیقاً یک Outbox Event با نوع `subscription.provision.requested` و کلید یکتای `order:<order_id>:provision:v1` درج می‌کند. سرویس نباید همان Event را دستی دوباره درج کند.

اگر هر مرحله شکست بخورد، کل Batch باید rollback شود؛ بنابراین نه برداشت بدون Order paid باقی می‌ماند و نه Order paid بدون رویداد Provisioning.

**نکته پیاده‌سازی:** در صورت Retry، سرویس ابتدا سند موجود را با idempotency key پیدا می‌کند و request hash را مقایسه می‌کند. نباید برای همان خرید سند دوم بسازد. اگر سند قبلاً posted و Order paid باشد، پاسخ قبلی برگردانده می‌شود؛ اگر وضعیت ناسازگار باشد، عملیات به reconciliation می‌رود و برداشت مجدد انجام نمی‌شود.

## 3. قرارداد Refund کامل

### 3.1 شرایط مجاز

- Order قبلاً paid شده و provisioning آن با شواهد قطعی شکست خورده است.
- پیش از Refund، سیستم باید با Cloudflare و Worker مقصد reconciliation کند و مطمئن شود سرویس یا Credential قابل‌استفاده‌ای ایجاد نشده است.
- timeout، قطع اتصال، پاسخ نامشخص یا عدم دریافت ACK به‌تنهایی شکست قطعی محسوب نمی‌شوند.
- در MVP فقط Refund کامل مبلغ خرید پشتیبانی می‌شود؛ Refund جزئی خارج از دامنه است.
- برای هر Order حداکثر یک Refund کامل مجاز است.

### 3.2 جدول Refund پیشنهادی

`refunds` حداقل شامل:

- `id`
- `order_id` با FK به Order
- `original_purchase_transaction_id` با FK به سند اصلی
- `refund_transaction_id` nullable و UNIQUE، با FK به سند Refund پس از Posting
- `amount_irr` مثبت
- `status`: `requested`, `approved`, `posted`, `rejected`
- `reason_code`, `reason_text`
- `verified_no_service_at`, `verified_by`
- `created_at`, `updated_at`

قیدها:
- `UNIQUE(order_id)` برای MVP؛ یک Refund کامل برای هر Order.
- `original_purchase_transaction_id` باید سند `purchase_debit` posted همان Order باشد.
- مبلغ Refund باید دقیقاً برابر مبلغ قابل‌استرداد سند خرید اصلی باشد.
- Refund transaction باید `transaction_type='refund_credit'` و `reference_type='refund'`, `reference_id=refunds.id` داشته باشد.
- خالص اثر سند Refund روی همان Wallet مشتری باید دقیقاً مثبت و برابر مبلغ Refund باشد؛ هیچ Wallet دیگری نباید تغییر کند.
- طرف مقابل، حساب سیستمی بازپرداخت/تعهد متناظر است؛ سیاست نهایی حسابداری آن باید با حسابدار/سیاست محصول بررسی شود.
- Refund نباید از پرداخت اصلی بیشتر شود؛ چون MVP فقط یک Refund کامل و یک پرداخت اولیه برای هر Order دارد، یکتایی Order + تطبیق مبلغ دقیق، سقف را enforce می‌کند.

### 3.3 تراکنش اتمیک Refund

در یک D1 Batch:

1. ایجاد Refund در وضعیت `requested` یا `approved` فقط پس از ثبت شواهد شکست قطعی و عدم ایجاد سرویس.
2. ساخت سند `refund_credit` به‌صورت Draft با reference به Refund.
3. درج Entryها و Posting سند.
4. اتصال `refund_transaction_id` و انتقال Refund به `posted`.
5. انتقال Order به `refunded` فقط پس از وجود سند Refund posted مطابق با همان Order، مبلغ و Wallet.
6. درج Audit event برای نتیجه Refund.

هر شکست در مراحل 2 تا 6 باید کل Batch را rollback کند. سند خرید اصلی تغییر یا حذف نمی‌شود؛ Refund یک سند جبرانی مستقل است.

## 4. قرارداد Outbox

### 4.1 فیلدهای پیشنهادی

- `id` TEXT PRIMARY KEY
- `event_type`؛ در MVP: `subscription.provision.requested`
- `aggregate_type` و `aggregate_id`؛ برای این رویداد Order
- `idempotency_key` UNIQUE
- `payload_json` با `json_valid`
- `status`: `pending`, `processing`, `retry`, `delivered`, `dead`
- `attempt_count` غیرمنفی
- `available_at`, `locked_until`, `lock_token`, `claimed_at`, `ack_lock_token`
- `created_at`, `delivered_at`, `last_error_code`

Payload فقط شناسه‌های پایدار لازم را حمل می‌کند؛ مانند `order_id`, `customer_user_id`, `order_item_id`. داده حساس یا نسخه کامل Credential در آن قرار نمی‌گیرد.

### 4.2 Claim امن و رقابت چند مصرف‌کننده

- مصرف‌کننده ابتدا یک candidate آماده را می‌خواند.
- سپس در یک D1 Batch، فقط همان Event را با شرط guarded update تصاحب می‌کند: وضعیت pending/retry و `available_at <= now` یا وضعیت processing با `locked_until <= now`.
- Claim موفق `status=processing`، `lock_token` تصادفی جدید، `claimed_at`، `locked_until` و `attempt_count+1` را ثبت می‌کند.
- هنگام ACK موفق، مصرف‌کننده باید `ack_lock_token` را برابر Token مالکیت فعلی بگذارد و هم‌زمان قفل را پاک کند؛ Trigger تطبیق Token را کنترل می‌کند.
- مصرف‌کننده باید با خواندن مجدد Event و تطبیق `lock_token` مالکیت را تأیید کند؛ انتخاب candidate به‌تنهایی مالکیت نیست.
- دو مصرف‌کننده ممکن است یک candidate بخوانند، اما فقط یکی باید بتواند guarded update را تصاحب کند.
- اگر Worker قبل از ACK از کار بیفتد، پس از انقضای lock رویداد دوباره قابل‌تصاحب می‌شود.
- استفاده از `UPDATE ... RETURNING` تا زمانی که پشتیبانی دقیق آن در D1 هدف آزمون نشده، پیش‌فرض طراحی نیست.

### 4.3 Retry، خطای مبهم و Dead Letter

- خطاهای گذرا با backoff نمایی محدود و jitter زمان‌بندی می‌شوند؛ مقدار پایه و سقف پس از آزمون عملیاتی تعیین می‌شود.
- پس از هر فراخوانی خارجی، نتیجه باید یکی از این حالت‌ها باشد: موفق قطعی، شکست قطعی، یا مبهم/نیازمند reconciliation.
- نتیجه مبهم نباید Event را به‌عنوان شکست نهایی علامت بزند و نباید Refund خودکار ایجاد کند.
- در نتیجه مبهم، همان idempotency key خارجی حفظ و وضعیت Worker/Cloudflare پیش از تکرار یا Refund بررسی می‌شود.
- `dead` فقط به معنی توقف retry خودکار و نیاز به بررسی/اقدام مدیریتی است؛ به معنی شکست قطعی Provisioning یا مجوز Refund نیست.
- خطاهای ثبت‌شده باید کد امن و خلاصه غیرحساس باشند؛ token، URL امضاشده و payload محرمانه ممنوع.

### 4.4 Idempotency در Provisioning

- کلید خارجی پایدار برای ساخت سرویس از شناسه Order/Order Item و نسخه عملیات مشتق می‌شود؛ نمونه: `viran:order:<id>:provision:v1`.
- Provisioning handler باید پیش از ساخت دوباره، Assignment/Subscription موجود را reconcile کند.
- Outbox حداقل یک‌بار تحویل می‌دهد؛ exactly-once در شبکه خارجی فرض نمی‌شود. اثر exactly-once باید با idempotency و reconciliation در handler ساخته شود.
- Event فقط پس از نتیجه قطعی و ثبت نتیجه آن در D1 به `delivered` می‌رود. اگر کار به صف داخلی دیگری منتقل شده، ACK فقط وقتی مجاز است که تحویل پایدار آن صف اثبات شده باشد.

## 5. مرز تراکنش D1 و Cloudflare API

داخل D1 Batch:
- Posting سند خرید یا Refund.
- تغییر وضعیت Order/Refund.
- ثبت Audit مرتبط.
- درج Outbox یا ثبت نتیجه قطعی عملیات.

خارج از D1 Batch:
- تماس Cloudflare API.
- ساخت/به‌روزرسانی Worker و Secret.
- تست سلامت مسیر سرویس.
- ارسال پیام Telegram.

بنابراین Batch دیتابیس و API Cloudflare یک تراکنش توزیع‌شده نیستند. الگوی Outbox + idempotency + reconciliation برای پوشش این مرز است.

## 6. آزمون‌های الزامی قبل از ادغام DDL

### خرید
1. خرید موفق، برداشت دقیق و Order paid و یک Outbox.
2. موجودی ناکافی؛ هیچ سند posted، Order paid یا Outbox باقی نماند.
3. دو درخواست هم‌زمان برای یک Order؛ فقط یک برداشت.
4. Retry با همان کلید و hash؛ نتیجه قبلی، بدون برداشت دوم.
5. همان کلید با hash متفاوت؛ Conflict.
6. خرید با Wallet یا actor متعلق به کاربر دیگر؛ رد.
7. مبلغ سند کمتر/بیشتر از total سفارش؛ رد.
8. Order paid بدون purchase_debit یا Outbox؛ رد/rollback.

### Refund
1. Refund کامل پس از شکست قطعی؛ Wallet دقیقاً به مبلغ خرید برگردد.
2. Refund بدون مدرک عدم ایجاد سرویس؛ رد.
3. Refund در وضعیت مبهم Cloudflare؛ رد.
4. Refund تکراری برای همان Order؛ رد یا نتیجه قبلی.
5. Refund بیش از مبلغ خرید یا به Wallet دیگر؛ رد.
6. Order refunded بدون سند refund posted؛ رد.
7. شکست در مرحله نهایی Batch؛ همه تغییرات همان Batch rollback شوند.

### Outbox
1. دو مصرف‌کننده هم‌زمان برای یک Event؛ فقط یکی Claim کند.
2. Worker crash بعد از Claim؛ Event پس از انقضای Lease دوباره قابل Claim شود.
3. crash بعد از ایجاد سرویس خارجی و پیش از ACK؛ retry با همان کلید سرویس تکراری نسازد.
4. timeout مبهم؛ reconciliation پیش از تکرار یا Refund.
5. backoff و dead-letter؛ Event از دست نرود و dead به معنی Refund خودکار نشود.
6. payload نامعتبر یا دارای داده حساس؛ رد شود.

### آزمون محیط
- اجرای SQLite از صفر و آزمون چند اتصال/رقابت.
- سپس اجرای مجموعه معادل روی D1 آزمایشی با binding واقعی.
- آزمون rollback در D1 Batch و guarded claim با دو درخواست هم‌زمان.
- تا پیش از موفقیت این مراحل، Migration Production مجاز نیست.

## 7. تصمیم‌هایی که برای تأیید کاربر نگه داشته شده‌اند

این سند هنوز پیشنهاد است. پیش از تبدیل آن به DDL یکپارچه، کاربر باید این موارد را تأیید کند:

1. قرارداد خرید: برداشت Wallet، Order paid و Outbox در یک D1 Batch؛ یک purchase_debit برای هر Order.
2. Refund در MVP فقط کامل، فقط بعد از شکست قطعی و اثبات عدم ایجاد سرویس؛ timeout مبهم هرگز به‌تنهایی مجوز Refund نیست.
3. Outbox با Claim مبتنی بر guarded update و lock token، تحویل حداقل یک‌بار، idempotency و reconciliation.
4. `dead` فقط توقف retry خودکار و نیازمند بررسی است، نه شکست قطعی یا Refund خودکار.

**مرز اعتبار:** این سند قرارداد پیشنهادی است؛ DDL یکپارچه، تست‌های این قرارداد، آزمون D1 و Migration هنوز ساخته یا اجرا نشده‌اند.


## 8. وضعیت اجرای Draft یکپارچه پس از تأیید

- قرارداد خرید/Refund/Outbox توسط کاربر تأیید شده است.
- Draft یکپارچه در `docs/sql/core-platform-schema.integrated.draft.sql` ساخته شده است؛ دو Draft مستقل قبلی به‌عنوان مرجع باقی مانده‌اند.
- Outbox Event با Trigger تغییر وضعیت Order به `paid` ایجاد می‌شود؛ این Trigger داخل همان تراکنش D1/SQLite اجرا می‌شود.
- Guardهای انتقال وضعیت Order، Refund و Outbox در Draft اضافه شده‌اند.
- آزمون‌های SQLite یکپارچه: 20 تست.
- آخرین اجرای CI: Run #39 با نتیجه موفق؛ مجموع مجموعه‌ها 68/68 تست SQLite.
- این نتیجه فقط SQLite را پوشش می‌دهد؛ هنوز هیچ آزمون D1 واقعی، Migration یا تغییر Production انجام نشده است.
- پیش از Migration باید آزمون D1، تراکنش Batch، Claim رقابتی، rollback و رفتار APIهای Cloudflare اجرا شود.
