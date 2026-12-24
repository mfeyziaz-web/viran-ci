# قرارداد پذیرش نشست Data Plane و اتصال امن سهمیه

**وضعیت:** ممیزی و قرارداد مرحله‌ای؛ هنوز سرویس اجرایی، Route، Migration یا Binding تولیدی نیست.  
**شاخه هدف:** `develop`  
**دامنه:** اتصال احراز هویت Credential به Durable Object سهمیه، صدور نشست و Grant اولیه، و مرزبندی sequenceها.  
**محدودیت:** هیچ منبع Cloudflare، حساب، Worker، D1، DO، Secret یا Binding واقعی ایجاد یا تغییر نمی‌کند.

## ۱. نتیجه ممیزی وضعیت موجود

اجزای زیر در مخزن وجود دارند:

- `resolveActiveCredentialByVlessUserId` در `src/services/active-credential-resolver.ts`، UUID ورودی را با HMAC lookup پیدا می‌کند و وضعیت فعال Credential، Subscription، User، Assignment، Worker و Cloudflare Account را از D1 بررسی می‌کند.
- `QuotaLedgerDO` در `src/providers/worker-native/quota-ledger-do.ts`، سهمیه مشترک را با SQLite و `transactionSync` نگه می‌دارد و Session و Byte Grant ایجاد می‌کند.
- مدل `quota-ledger-model.ts` ناوردایی `consumed_bytes + reserved_bytes <= limit_bytes` را enforce می‌کند و Grant نامعلوم را رزروشده نگه می‌دارد.
- Outbox در DO وجود دارد و وضعیت کلی Ledger را ثبت می‌کند.
- Usage Ingestion موجود، مسیر مستقل D1 با HMAC سراسری دارد و هنوز به DO متصل نیست.

این اجزا به‌تنهایی یک مسیر Admission کامل نمی‌سازند. هیچ Routeای در `src/index.ts` آن‌ها را به هم متصل نکرده و این جداسازی فعلاً عمدی است.

## ۲. موانع لازم پیش از اتصال Runtime

### ۲.۱ منبع حقیقت برای ایجاد Ledger

متد فعلی `createLedger(subscriptionId, limitBytes, expiresAtMs)` ورودی limit و expiry را از فراخواننده می‌گیرد. در مسیر واقعی، این مقادیر نباید از کلاینت یا درخواست VLESS پذیرفته شوند.

قبل از ساخت Ledger باید snapshot معتبر D1 برای همان Subscription خوانده شود: شناسه داخلی Subscription، سقف بایت، مصرف و رزرو جاری، زمان انقضا و وضعیت. ایجاد یا همگام‌سازی Ledger باید idempotent باشد و اگر snapshot با Ledger موجود تعارض دارد، fail-closed شود؛ بازنویسی خاموش سهمیه یا مصرف ممنوع است.

DO نباید به‌تنهایی مرجع وضعیت فروش، پرداخت یا تمدید باشد. D1 منبع حقیقت تجاری است؛ DO مرجع اتمیک Grantهای لحظه‌ای در زمان اجرای Data Plane خواهد بود. همگام‌سازی تغییر وضعیت و revoke باید قرارداد جداگانه و قابل audit داشته باشد.

### ۲.۲ Admission اتمیک

در حال حاضر `openSession` و `issueGrant` دو فراخوانی مستقل‌اند. اگر فراخوانی اول موفق و دومی ناموفق یا مبهم شود، Session نیمه‌ساخته باقی می‌ماند. برای Admission واقعی باید یک متد اتمیک DO طراحی شود که در یک `transactionSync`:

1. فعال‌بودن Ledger و expiry را بررسی کند؛
2. هویت immutable نشست را ثبت یا retry دقیق را تشخیص دهد؛
3. Grant اولیه را با sequence مورد انتظار ایجاد کند؛
4. رزرو را افزایش دهد؛
5. یک رویداد outbox پایدار با شناسه و جزئیات همان عملیات درج کند.

اگر هر شرط شکست بخورد، هیچ بخشی از Session یا Grant نباید commit شود. پاسخ مبهم شبکه باید با همان idempotency key قابل بازیابی باشد؛ ساخت Session/Grant جدید برای retry مجاز نیست.

### ۲.۳ هویت نشست و منبع اندازه‌گیری

`sessionId`، `sourceInstanceId` و `measurementEpoch` باید توسط Worker مورد اعتماد تولید یا از پیکربندی معتبر همان Worker دریافت شوند. این مقادیر نباید از پیام کاربر یا از UUID VLESS پذیرفته شوند.

هویت Session باید به این مقادیر immutable مقید باشد:
- subscription داخلی؛
- credential ID و credential version؛
- assignment ID و worker ID؛
- source instance و measurement epoch؛
- شناسه Lease در D1، در صورتی که Lease مربوط به همان نشست صادر شده باشد.

تغییر هرکدام به معنی نشست جدید است، نه ویرایش هویت نشست قبلی.

### ۲.۴ هم‌ترازی Sequenceها

دو قرارداد فعلی عمداً یا ناخواسته مبدأ یکسان ندارند:

- مدل DO، sequence مربوط به Byte Grant را از **۱** شروع می‌کند.
- Usage Batch/Final Watermark در D1، sequence مربوط به Stream را از **۰** شروع می‌کند؛ برای Stream بدون Batch، Final Sequence برابر **-۱** است.

این دو sequence نباید بدون نام‌گذاری و mapping با یکدیگر مقایسه شوند. پیشنهاد این قرارداد:

- `grant_sequence` در DO از ۱ شروع شود.
- `batch_sequence` در D1 از ۰ شروع شود.
- در نسخه MVP که هر Grant دقیقاً یک گزارش تجمعی settle شده تولید می‌کند، نگاشت صریح `batch_sequence = grant_sequence - 1` باشد.
- Final Watermark فقط `batch_sequence` را اعلام کند؛ هیچ‌گاه شماره Grant را به‌عنوان Final Sequence ارسال نکند.
- اگر در آینده یک Grant چند Batch داشته باشد، این نگاشت دیگر معتبر نیست و باید قرارداد جدیدی با sequence مستقل و checkpointها تصویب شود.

این mapping باید در یک تابع واحد، تست‌شده و نسخه‌دار پیاده شود؛ تبدیل پراکنده در چند سرویس ممنوع است.

## ۳. شکاف Outbox و D1

Outbox فعلی DO عمدتاً snapshot تجمیعی Ledger را منتشر می‌کند: revision، limit، consumed، reserved و status. این snapshot برای اثبات و انتقال تک‌تک رویدادهای مصرف کافی نیست؛ شناسه Grant، شناسه Report، بایت‌های Upload/Download، هویت Session/Lease و sequence در payload فعلی وجود ندارند.

قبل از اتصال DO به Usage Ingestion یا Ledger D1 باید یک رویداد append-only نسخه‌دار تعریف شود که حداقل شامل موارد زیر باشد:

- event ID یکتا و پایدار؛
- subscription، lease، assignment و worker؛
- session، source instance و measurement epoch؛
- grant ID و grant sequence؛
- report ID و batch sequence؛
- bytes up، bytes down و مجموع؛
- revision و زمان ثبت سمت DO؛
- schema version و نوع transition.

ارسال Outbox باید at-least-once باشد و D1 باید با event ID و payload hash تکرار را idempotent تشخیص دهد. ACK فقط بعد از commit قطعی D1 ثبت شود. Snapshot تجمیعی برای تطبیق دوره‌ای مفید است، اما جایگزین رویدادهای جزئی و دفترکل immutable نیست.

## ۴. کلید و اعتماد گزارش

HMAC سراسری فعلی Usage Ingestion برای چند Worker مستقل مرز اعتماد کافی ندارد. پیش از Production باید کلید گزارش مختص Worker/Account یا هویت نامتقارن با کلید خصوصی محدود به منبع طراحی شود. کلید خام نباید در D1، Outbox، لاگ یا کانفیگ مشتری قرار گیرد.

گزارش DO→D1 باید از گزارش مستقیم Worker→D1 متمایز باشد؛ هر مسیر باید هویت فرستنده، namespace شناسه‌ها و قرارداد replay مستقل داشته باشد. پذیرش گزارش خام با HMAC سراسری نباید راه میان‌بر برای تسویه Grantهای DO شود.

## ۵. کنترل‌های لازم برای قطع و revoke

- Grant فقط تا سقف بایت صادرشده قابل forward است؛ Worker باید شمارنده محلی Upload+Download را پیش از هر forward کنترل کند.
- در تمام مدت نشست، هیچ بایتی بیش از Grant باز قابل انتقال نیست.
- Grant نامعلوم پس از crash همچنان رزرو می‌ماند؛ پایان زمان Lease به‌تنهایی دلیل مصرف صفر نیست.
- revoke یا expiry باید Grant جدید را متوقف کند. نشست فعال در checkpoint بعدی باید بسته شود؛ برای توقف سریع‌تر، مسیر revoke/push مستقل لازم است.
- گزارش دیررس معتبر می‌تواند Grant قبلی را settle کند، اما نباید Session یا Subscription را دوباره فعال کند.
- اگر Outbox یا D1 در دسترس نباشد، DO نباید رزرو را آزاد کند یا انتقال را فراتر از Grant باز ادامه دهد.

## ۶. مراحل پیاده‌سازی و معیار پذیرش

### مرحله A — اصلاح مدل و API داخلی DO
1. متد اتمیک Admission برای Session + Grant اولیه.
2. idempotency key و بررسی تعارض هویت immutable.
3. ایجاد Ledger فقط از snapshot معتبر D1 و رفتار conflict روشن.
4. رویداد Outbox جزئی و نسخه‌دار برای Grant و settlement.
5. تست رقابت چند نشست، retry مبهم، expiry، revoke، outbox retry و rollback.

### مرحله B — آداپتور Control Plane
1. resolver فعال Credential را فراخوانی کند.
2. snapshot D1 و Lease مناسب را دوباره بررسی کند.
3. شناسه‌های server-generated را بسازد.
4. DO را برای Admission فراخوانی کند.
5. تنها پس از دریافت Grant معتبر اجازه عبور به مرحله اتصال مقصد داده شود.

### مرحله C — گزارش و تسویه
1. mapping نسخه‌دار grant_sequence به batch_sequence.
2. تحویل Outbox با هویت منبع و idempotency به D1.
3. تطبیق DO و D1 و جلوگیری از ثبت دوباره مصرف.
4. Final Watermark بر اساس batch sequence و فقط پس از تکمیل توالی.

### مرحله D — اتصال Data Plane
فقط پس از موفقیت A تا C، مسیر WebSocket/VLESS/DNS/TCP/Bridge می‌تواند به هم متصل شود. تا آن زمان هیچ Route عمومی یا Data Plane فعالی اضافه نمی‌شود.

## ۷. وضعیت Cloudflare و هزینه

در پیکربندی فعلی، Binding و Migration مربوط به `QUOTA_LEDGER` در بخش `env.test` دیده می‌شوند؛ Binding تولیدی در تنظیمات اصلی تعریف نشده است. این نکته باید در برنامه استقرار جداگانه بررسی شود، نه اینکه در این مرحله با افزودن Binding یا Migration واقعی تغییر داده شود.

استفاده از Durable Objects و درخواست‌های RPC، SQLite writes و outbox هزینه/سهمیه دارد. «کاملاً رایگان» بودن معماری فقط پس از محاسبه نرخ نشست، تعداد Grantها، checkpointها، مدت اتصال و سقف‌های جاری پلن قابل ادعاست. Grantهای کوچک‌تر RPC بیشتر و رزرو نامعلوم کمتر ایجاد می‌کنند؛ اندازه Grant هنوز انتخاب نشده است.

## ۸. مرز ایمنی

این سند مجوز Deploy یا تغییر Cloudflare نیست. در این مرحله:
- Route جدید اضافه نمی‌شود؛
- Binding یا migration تولیدی اضافه نمی‌شود؛
- Secret یا کلید واقعی ساخته نمی‌شود؛
- هیچ Worker یا Data Plane واقعی فعال نمی‌شود؛
- هیچ رزرو یا مصرف واقعی تغییر نمی‌کند.

## ۳.۱ یافته ممیزی قرارداد Outbox و D1 — ۲۰۲۶-۱۲-۱۲

بررسی مستقیم کد شاخه `develop` نشان می‌دهد Outbox نسخه ۲ در
`src/providers/worker-native/quota-ledger-do.ts` اکنون جزئیات Grant و Report
را ثبت می‌کند؛ بنابراین توصیف قدیمی بخش ۳ که Outbox را صرفاً snapshot تجمیعی
می‌دانست، دیگر دقیق نیست.

با این حال اتصال آن به Migration ۰۰۰۹ هنوز ایمن نیست و موانع زیر باید پیش از
ساخت Dispatcher برطرف شوند:

1. **زمان مشاهده در تسویه DO وجود ندارد.** نوع `QuotaReport` و ورودی
   `settleByteGrant` فقط `reportId`، `grantId`، `bytesUp` و
   `bytesDown` را نگه می‌دارند. در مقابل Trigger جدول
   `quota_grant_settlements` مقدار `observed_at` را در بازه
   `issued_at..expires_at` کنترل می‌کند. `occurredAtMs` در Outbox زمان
   تغییر Ledger است و نباید بدون قرارداد صریح به‌جای زمان مشاهده ترافیک
   استفاده شود.

2. **بازه اعتبار Grant در Outbox کامل نیست.** رویداد فعلی زمان رخداد و مقدار
   Grant را دارد، اما `expiresAtMs` مستقل برای همان Grant ندارد. Migration
   ۰۰۰۹ برای ساخت Lease به `issued_at` و `expires_at` نیاز دارد؛ زمان
   انقضای Subscription به‌تنهایی جایگزین Lease expiry نیست مگر اینکه قرارداد
   صریحاً همین برابری را تعریف و enforce کند.

3. **شناسه‌های Outbox دو سطح دارند.** `quota_outbox.event_id` عددی و محلی
   به همان DO است؛ `detail.eventId` رشته‌ای و شامل هویت DO و revision است.
   Inbox D1 باید `ledger_id` را از هویت قطعی DO و `event_id` را از شناسه
   ترتیبی همان Outbox بگیرد. برای dedupe سطح سراسری نیز `detail.eventId`
   و `payload_hash` باید بررسی شوند؛ این دو شناسه قابل جایگزینی با یکدیگر
   نیستند.

4. **نوع رویداد نیازمند نگاشت نسخه‌دار است.** نوع داخلی DO مانند
   `grant.issued` با مقادیر مجاز Inbox مانند `quota.grant.issued`
   یکسان نیست. Dispatcher باید نگاشت صریح داشته باشد و نوع ستون
   `quota_outbox.event_type` را با `detail.eventType` داخل payload تطبیق
   دهد؛ mismatch باید قرنطینه شود، نه اینکه حدس زده شود.

5. **رویداد صدور باید Lease را با هویت ثابت بسازد.** Migration ۰۰۰۹ برای
   `quota_leases` به Subscription، Assignment، Worker، Session،
   Source Instance، Measurement Epoch، Grant، زمان صدور، زمان انقضا و
   reporting cutoff نیاز دارد. تا وقتی تمام این فیلدها از منبع معتبر و با
   semantics مشخص فراهم نشده‌اند، درج Inbox به‌تنهایی مجوز ساخت Lease نیست.

6. **ACK پس از D1 commit باید شامل نتیجه قطعی باشد.** ACK فعلی DO فقط
   `event_id` عددی را می‌گیرد. Dispatcher باید پس از commit موفق یا تشخیص
   duplicate یکسان، همان event را ACK کند. تعارض hash، event identity یا
   payload باید در Inbox/Conflict ثبت و قرنطینه شود؛ خطای موقت D1 نباید ACK
   شود.

### قرارداد لازم پیش از Dispatcher

- افزودن `observedAtMs` معتبر و پایدار به گزارش تسویه DO؛
- تعریف زمان انقضای هر Grant و reporting cutoff از منبع معتبر؛
- نگاشت دقیق `ledger_id`، `event_id` و `detail.eventId`؛
- parser واحد برای envelope و نگاشت نوع رویداد؛
- تراکنش D1 اتمیک برای Inbox + Lease/Settlement + وضعیت applied؛
- ACK در DO فقط بعد از commit یا duplicate کاملاً یکسان؛
- تست crash بین commit D1 و ACK، replay، hash conflict، ترتیب نامنظم،
  Grant نامعلوم و گزارش دیررس.

این بخش یک یافته ممیزی است، نه مجوز فعال‌سازی مسیر اجرایی. تا تکمیل قرارداد و
تست‌های فوق، مسیر عمومی و Dispatcher داخلی به DO متصل نمی‌شوند و هیچ منبع
واقعی Cloudflare تغییر نمی‌کند.

### جزئیات تطبیق مدل Durable Object با نیازهای زمانی D1

ممیزی عمیق‌تر فایل‌های `quota-ledger-model.ts` و
`quota-ledger-do.ts` موارد زیر را نیز مشخص کرد:

- `QuotaReport` فقط شناسه گزارش، شناسه Grant، مجموع بایت و تفکیک up/down
  را نگه می‌دارد؛ `observedAtMs` ندارد.
- `ByteGrant` زمان صدور یا زمان انقضای Grant را نگه نمی‌دارد.
- جدول‌های محلی `quota_byte_grants` و `quota_usage_reports` نیز ستون‌های
  زمانی متناظر ندارند؛ بنابراین افزودن فیلد فقط به JSON Outbox کافی نیست و
  باید migration داخلی SQLite در DO و سازگاری داده‌های قدیمی هم طراحی شود.
- `writeState` مقدار `occurredAtMs` را با `Date.now()` در زمان ثبت
  transition می‌سازد. این مقدار زمان ثبت رویداد در DO است، نه الزاماً زمان
  مشاهده ترافیک و نباید در D1 به‌عنوان `observed_at` استفاده شود.
- `settleGrant` فعلاً زمان یا بازهٔ اعتبار Grant را دریافت نمی‌کند؛ بنابراین
  D1 نمی‌تواند از خود رویداد تسویه، انقضای واقعی Grant را بازسازی کند.

### ترتیب امن اصلاح قرارداد زمانی

1. ابتدا semantics زمانی Grant تصویب شود: زمان صدور، مدت/شرط انقضا و reporting
   cutoff. این سیاست باید با expiry اشتراک و حداکثر زمان اتصال سازگار باشد.
2. زمان مشاهدهٔ گزارش باید از گزارش‌دهندهٔ مورد اعتماد بیاید و همراه هویت
   Worker/instance و measurement epoch در پیام احرازاصالت‌شده قرار گیرد؛
   زمان دریافت DO یا D1 جایگزین آن نیست.
3. فیلدهای زمانی به مدل، validator، SQLite persistence، migration سازگار با
   داده‌های قدیمی، Outbox parser و تست‌های replay/idempotency اضافه شوند.
4. سپس Dispatcher با تست‌های مرزی زمانی و تست crash/replay ساخته شود.

### سیاست مصوب مهلت گزارش دیررس — ۲۰۲۶-۱۲-۱۲

مهلت دریافت گزارش دیررس پس از پایان Lease برابر **۱۰ دقیقه (۶۰۰٬۰۰۰ میلی‌ثانیه)** است.

قرارداد زمانی:

- `issued_at` زمان شروع اعتبار Grant/Lease است و از منبع معتبر Control Plane می‌آید.
- `expires_at` پایان قطعی مجوز انتقال داده برای همان Lease/Grant است. مشاهده ترافیک باید در بازه `issued_at <= observed_at <= expires_at` قرار گیرد.
- `reporting_cutoff_at = expires_at + 600000` است؛ این مقدار باید هنگام ایجاد Lease به‌صورت قطعی ذخیره شود، نه هنگام دریافت گزارش محاسبه مجدد شود.
- در زمان `expires_at`، صدور Grant جدید و انتقال داده فوراً متوقف می‌شود. مهلت گزارش دیررس دسترسی کاربر یا عمر مجوز انتقال را تمدید نمی‌کند.
- گزارش معتبرِ مشاهده‌شده حداکثر تا `expires_at`، در صورتی پذیرفته می‌شود که حداکثر تا `reporting_cutoff_at` به D1 برسد و سایر کنترل‌های هویت، امضا، sequence، hash و سهمیه را بگذراند.
- پس از `reporting_cutoff_at`، گزارش جدید برای آن Lease پذیرفته نمی‌شود؛ به‌جای تغییر مصرف/رزرو، در مسیر conflict/quarantine ثبت می‌شود تا بررسی اپراتوری انجام شود.
- رزرو Grant نامعلوم تا پایان مهلت گزارش نگه داشته می‌شود. آزادسازی فقط پس از Final Watermark/تسویه قطعی یا فرآیند انقضای پس از cutoff انجام می‌شود؛ صرف رسیدن زمان انقضا، رزرو را زودتر آزاد نمی‌کند.
- گزارش دیررس پس از آزادسازی رزرو هرگز نباید رزرو را دوباره کم کند یا Subscription را دوباره فعال کند.
- زمان‌ها بر حسب Unix epoch milliseconds نگهداری می‌شوند؛ ستون‌های زمانی Migration ۰۰۰۹ نیز بر همین مبنا هستند. تبدیل واحد فقط در مرزهایی انجام شود که قرارداد موجود صراحتاً واحد دیگری دارد و باید با کنترل safe-integer باشد.
- `reporting_cutoff_at` نباید از مقدار ذخیره‌شده کوتاه‌تر شود و retryها باید همان cutoff اولیه را حفظ کنند.

این ۱۰ دقیقه یک سیاست محافظه‌کارانهٔ اولیه است و پس از مشاهده تأخیر واقعی گزارش‌ها در محیط آزمایشی قابل بازبینی است؛ اما تغییر آن باید نسخه‌دار و برای Leaseهای جدید اعمال شود، نه با بازنویسی cutoff رکوردهای قبلی.

این تصمیم فقط قرارداد معماری را تثبیت می‌کند. افزودن زمان‌ها به مدل DO، SQLite و Outbox و سپس Dispatcher همچنان مراحل جداگانه‌اند. تا تکمیل آن‌ها هیچ مسیر عمومی یا منبع واقعی Cloudflare فعال نمی‌شود.


## Lease and quota-report timestamp contract

The quota Durable Object must receive the immutable time tuple from the authoritative
D1 `quota_leases` row for each grant:

- `issued_at` is the lease issue time.
- `expires_at` is the last instant at which traffic may be observed.
- `reporting_cutoff_at` is exactly `expires_at + 600000` milliseconds.

A grant stores this tuple and rejects incomplete or inconsistent metadata. The
ten-minute reporting grace does not extend traffic authorization. Usage reports
carry `observedAtMs`, supplied by the authenticated measurement source and checked
against the lease interval. The Durable Object assigns `settledAtMs` using its
own clock; callers cannot choose this timestamp. D1 assigns `received_at` when
the inbox/settlement transaction is received. The three timestamps are distinct:
`observed_at <= settled_at <= received_at`, with `observed_at <= expires_at`
and `received_at <= reporting_cutoff_at`.

Legacy Durable Object rows without the immutable lease tuple remain readable for
recovery, but they cannot be newly settled: the missing metadata fails closed.
The SQLite adapter adds nullable columns in place so existing Durable Object
storage is not discarded. New Outbox detail records use detail schema version 2;
the parser continues to read older version 1 records by normalizing absent time
fields to null. This change does not activate the public Data Plane route or
apply any Cloudflare D1 migration.
