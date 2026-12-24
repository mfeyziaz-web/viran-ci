# ممیزی شواهد ظرفیت برای پروفایل مشترک منابع MVP

**وضعیت:** بررسی کد و قراردادهای موجود؛ بدون تصویب Resource قابل رزرو.  
**مبنای بررسی:** شاخه تصمیم پروفایل مشترک، پس از PR #10.  
**هدف:** مشخص‌کردن اینکه چه داده‌ای واقعاً برای تعیین Resource Type، واحد و مقدار پروفایل مشترک در دسترس است.

## 1. نتیجه اجرایی

در وضعیت فعلی، شواهد موجود برای تعیین مقدار عددی یک Resource مشترک و قابل رزرو برای Workerهای VLESS کافی نیست.

بنابراین:
- تصمیم استفاده از یک پروفایل مشترک پابرجاست.
- هنوز نباید Resource Pool جدید یا مقدار تقاضای حدسی ساخته شود.
- تخصیص عادی Worker تا زمان وجود Resource قابل رزرو و داده عملیاتی معتبر باید fail-closed بماند.
- این نتیجه مانع ادامه توسعه لایه‌های مستقل خرید، صف کار و قرارداد provisioning نیست؛ فقط مانع تخصیص ظرفیت بدون مبنا است.

## 2. شواهدی که واقعاً در مخزن وجود دارد

### 2.1 ظرفیت Pool

در `docs/sql/infrastructure-capacity-schema.draft.sql` جدول `capacity_pools` این قراردادها را دارد:
- `resource_type` و `unit` برای هویت منبع و واحد canonical؛
- `accounting_mode` با دو حالت measured و commitment؛
- `measurement_kind` با cumulative، delta و gauge؛
- `nominal_limit` و `operational_limit`؛
- شمارنده‌های consumed، committed و reserved؛
- immutable بودن قرارداد Pool پس از ایجاد.

این Schema یک چارچوب حسابداری ظرفیت است، نه مدرک وجود یک منبع فنی مشخص یا مقدار ظرفیت واقعی Cloudflare.

### 2.2 قرارداد گزارش ظرفیت

در `capacity-report-ingestion-contract.fa.md` مسیر Inbox و Observation، منبع گزارش، scope، epoch/sequence، تازگی، confidence و سازگاری Registry تعریف شده‌اند.

اما این قرارداد به‌تنهایی تولیدکننده گزارش نیست. در درخت Source بررسی‌شده، پیاده‌سازی اجرایی مستقلی برای ingestion گزارش‌های ظرفیت و اتصال authoritative به Pool پیدا نشد. وجود جدول/قرارداد draft نباید با وجود داده زنده اشتباه گرفته شود.

### 2.3 داده سلامت Worker

مدل Worker داده‌هایی مانند heartbeat، آخرین service check، آخرین service success و شمارنده شکست متوالی را نگه می‌دارد. این داده‌ها برای رد Worker ناسالم یا stale مفیدند.

این فیلدها ظرفیت آزاد یا سقف عملیاتی قابل رزرو را اثبات نمی‌کنند. همچنین به‌تنهایی تاریخچه latency و نرخ موفقیت در پنجره زمانی نمی‌سازند.

### 2.4 Data Plane و VLESS

کد Native VLESS و WebSocket/TCP bridge نشان می‌دهد:
- مسیر relay از صف بایت محدودشده استفاده می‌کند؛
- اندازه پیام، تعداد chunk و بایت‌های صف، و WebSocket buffered bytes سقف‌های دفاعی نرم‌افزاری دارند؛
- Quota Ledger مشتری، بایت‌های upload و download را برای سهمیه مشتری جمع می‌کند.

این موارد ظرفیت کل Worker یا سهمیه منابع قابل رزرو برای یک Assignment نیستند:
- سقف داخلی queue، ظرفیت provider یا حداکثر اتصال هم‌زمان Worker را تعیین نمی‌کند؛
- بایت مصرفی مشتری، مصرف CPU، حافظه یا ظرفیت اتصال را اندازه نمی‌گیرد؛
- quota مشتری نباید به‌عنوان Pool زیرساختی دوباره در حسابداری ظرفیت استفاده شود.

## 3. طبقه‌بندی شواهد

| مورد | داده/واحد قابل مشاهده | طبقه فعلی | مجوز ورود به پروفایل رزروی |
|---|---|---|---|
| Customer upload + download | bytes | سهمیه مشتری | خیر؛ با ظرفیت زیرساخت متفاوت است |
| Relay queue limits | bytes و chunks درون یک runtime | حد دفاعی محلی | خیر؛ سقف عملیاتی Worker نیست |
| Heartbeat / service check | timestamp و failure count | Telemetry سلامت | خیر |
| Service latency / error rate | قرارداد مفهومی یا داده موردنیاز | Telemetry candidate | خیر، تا وقتی منبع authoritative و پنجره اندازه‌گیری اثبات نشود |
| Active connections | connection count | Telemetry candidate | خیر، تا وقتی شمارش کامل، attribution و سقف امن اثبات شود |
| CPU / memory / provider limits | در شواهد Source بررسی‌شده اندازه‌گیری authoritative متصل به Pool پیدا نشد | اثبات‌نشده | خیر |
| Assignment commitment slots | واحد سیاستی assignment | candidate سیاستی | فقط پس از تصویب سیاست، سقف محافظه‌کارانه، رزرو اتمیک و تفکیک روشن از ظرفیت فنی Provider |

## 4. تصمیم‌های منفی لازم برای جلوگیری از خطا

1. از GB اشتراک یا مدت اشتراک، CPU، RAM، اتصال یا throughput استنتاج نمی‌شود.
2. مقدار queue buffer به‌عنوان ظرفیت Worker یا ظرفیت قابل تخصیص استفاده نمی‌شود.
3. سهمیه بایت مشتری با ظرفیت عملیاتی Worker ادغام نمی‌شود.
4. heartbeat یا آخرین service success جایگزین operational_limit نمی‌شود.
5. تعداد اتصال جاری، تا پیش از اثبات سقف و انتساب، telemetry باقی می‌ماند.
6. هیچ مقدار nominal یا operational از حدس، مستندات عمومی نامرتبط یا یک اجرای منفرد ساخته نمی‌شود.
7. Pool با `operational_limit = NULL` برای رزرو جدید قابل استفاده نیست.

## 5. مسیر لازم برای تبدیل یک نامزد به Resource رزروی

برای هر نامزد باید پیش از ثبت در Registry شواهد زیر جمع‌آوری شود:

1. **تعریف و واحد:** معنای دقیق Resource، scope و واحد canonical.
2. **منبع authoritative:** API، runtime instrumentation یا گزارش معتبر و قابل تکرار که مقدار را تولید می‌کند.
3. **Attribution:** امکان انتساب دقیق اندازه‌گیری به Account، Worker یا Assignment مطابق نوع حسابداری.
4. **سقف عملیاتی:** مقدار محافظه‌کارانه قابل دفاع، همراه با منبع و زمان مشاهده؛ مقدار نامعلوم NULL می‌ماند.
5. **Semantics:** cumulative/delta/gauge و mapping صریح به consumed/committed/reserved.
6. **Freshness و confidence:** آستانه‌های مبتنی بر رفتار واقعی منبع، نه اعداد دلخواه.
7. **آزمون بار و هم‌زمانی:** اثبات عدم over-allocation در رزروهای هم‌زمان و رفتار امن هنگام stale report، افت سقف و خرابی Worker.
8. **Reconciliation:** رفتار گزارش دیررس، تکراری، خارج از ترتیب و اختلاف با شمارنده‌ها.

تنها پس از عبور از تمام این شروط می‌توان Resource را `reservable` کرد.

## 6. گام بعدی پیشنهادی

گام بعد، ساخت یک نمونه اندازه‌گیری کنترل‌شده و غیرتولیدی برای یک Worker آزمایشی است؛ نه افزودن Pool به محیط واقعی.

این آزمایش باید ابتدا یک نامزد مشخص را انتخاب کند. برای نمونه، اگر active connections بررسی شود، باید شمارنده اتصال در تمام مسیرهای باز/بسته‌شدن و قطع ناگهانی، به تفکیک Assignment، قابل تطبیق باشد؛ سپس سقف عملیاتی با آزمون بار و safety margin تعیین شود. تا پیش از آن، این شاخص فقط telemetry است.

در صورت نبود امکان اندازه‌گیری authoritative از خود Worker/Provider، باید نامزد دیگری بررسی شود یا مدل commitment سیاستی جداگانه با برچسب صریح «ظرفیت فنی Provider نیست» پیشنهاد شود. این دو مدل نباید با هم خلط شوند.

## 7. محدوده این تغییر

این سند فقط یافته‌های ممیزی را ثبت می‌کند. هیچ کد اجرایی، Migration، Pool، Secret، Binding، Route، Cron، Webhook، منبع Cloudflare یا استقرار تغییری نمی‌کند. PRهای زنجیره همچنان Draft و ادغام‌نشده باقی می‌مانند.
