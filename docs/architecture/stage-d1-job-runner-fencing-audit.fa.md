# ممیزی مرز Lease و طرح اتصال Intent به Commerce Job Runner

**وضعیت:** ممیزی معماری؛ بدون تغییر Runtime یا اتصال Provisioning  
**مبنای بررسی:** PR40، شاخه `feat/stage-d1-credential-intent-d1-store`  
**هدف:** تعیین گیت‌های لازم پیش از اتصال D1 Intent Store به Job Runner  
**مرز ایمنی:** این سند هیچ Migration، Secret، Binding، Route، Provider، Worker، Assignment، Subscription، Telegram، Cloudflare Resource یا Deployment را تغییر نمی‌دهد.

## 1. نتیجهٔ ممیزی

ذخیره‌سازی Intent در PR40 برای درج یکتا، بازیابی برنده، رمزگذاری و کنترل Lease در مسیر Intent یک پایهٔ مفید فراهم می‌کند؛ اما اتصال آن به Runner هنوز ایمن نیست.

**مانع اصلی:** توابع فعلی `completeCommerceProvisioningJob` و `retryCommerceProvisioningJob` در `commerce-provisioning-job-runner.ts` وجود Lock Token را بررسی می‌کنند، اما در شرط SQL خود اعتبار زمانی Lease را کنترل نمی‌کنند.

در نتیجه اگر Lease منقضی شده باشد ولی Runner دیگری هنوز Job را با Token تازه Claim نکرده باشد، Token قبلی همچنان در ردیف باقی می‌ماند و Runner قدیمی می‌تواند تا پیش از Reclaim شدن Job آن را Complete یا Retry کند. این رفتار با معنای Lease منقضی‌شونده و fencing سخت‌گیرانه سازگار نیست.

## 2. شواهد کد فعلی

### 2.1 Claim
`claimNextCommerceProvisioningJob`:
- Jobهای queued/retry آماده را Claim می‌کند.
- Job با وضعیت processing را پس از `locked_until <= now` قابل Reclaim می‌داند.
- هنگام Claim، Lock Token جدید و `locked_until` جدید ثبت می‌کند.

### 2.2 Complete
`completeCommerceProvisioningJob`:
- شرط Update شامل Job ID، وضعیت processing و Lock Token است.
- شرط `locked_until > now` ندارد.
- بررسی وجود Subscription فعال، Assignment فعال و Credential فعال انجام می‌شود، اما این شروط جای اعتبار زمانی Lease را نمی‌گیرند.
- بررسی `stillOwned` پس از Update نیز فقط وضعیت processing و Token را می‌سنجد.

### 2.3 Retry
`retryCommerceProvisioningJob`:
- خواندن attempt count فقط وضعیت processing و Lock Token را می‌سنجد.
- Update نهایی نیز Token و attempt count را می‌سنجد.
- هیچ‌کدام `locked_until > now` را الزام نمی‌کنند.

### 2.4 Intent Store
در PR40، توابع `persistCommerceCredentialIntent`، `readOwnedIntent` و `markCommerceCredentialIntentIssued` اعتبار Lease را با `locked_until > now` کنترل می‌کنند. این کنترل در Intent Store درست است، اما اگر Complete/Retry قرارداد ضعیف‌تری داشته باشند، کل چرخه یکپارچه نیست.

## 3. اصلاح لازم پیش از اتصال Runner

یک PR مستقل باید قرارداد Lease را در تمام مسیرهای تغییر وضعیت یکسان کند:

1. هر Update تغییردهندهٔ Job باید شرط `locked_until > now` داشته باشد.
2. خواندن attempt count در Retry نیز باید Lease زنده را الزام کند.
3. بررسی نتیجه پس از Update باید فقط Lease زنده را مالک معتبر بداند؛ Token منقضی نباید مالکیت اجرایی ایجاد کند.
4. نتیجهٔ منقضی‌شدن Lease باید `lease_lost` باشد؛ نه `retry_scheduled`، `dead_lettered` یا `completed`.
5. Claim مجدد پس از انقضا باید با Token جدید، عملیات Runner قبلی را غیرمجاز کند.
6. همهٔ عملیات Intent و Job باید از یک `now` ثابت در هر تصمیم استفاده کنند؛ زمان ورودی نامعتبر رد شود.

## 4. تست‌های الزامی Lease

تست‌ها باید با SQLite واقعی و Migration chain کامل اضافه شوند:

- Complete قبل از انقضا با Token صحیح موفق شود.
- Complete دقیقاً در مرز `locked_until` رد شود.
- Complete پس از انقضا، پیش از Reclaim، `lease_lost` برگرداند.
- Retry قبل از انقضا موفق شود.
- Retry در مرز انقضا و پس از آن `lease_lost` برگرداند.
- پس از Reclaim با Token جدید، Complete/Retry با Token قدیمی رد شود.
- دو Runner هم‌زمان نتوانند یک Job را با Tokenهای متفاوت settle کنند.
- شکست یا نتیجهٔ مبهم در Intent Store باعث آزادسازی یا Retry بدون مالکیت معتبر نشود.

## 5. گیت‌های معماری دیگر برای اتصال Intent

### 5.1 Assignment و Endpoint
Intent به Subscription، Assignment، Worker و Endpoint Revision ثابت متصل است. قبل از ساخت Intent باید Caller ثابت کند:
- Assignment واقعاً برای همان Job/Subscription است و در زمان ساخت مجاز و فعال است.
- Endpoint Metadata از منبع Provider مورداعتماد آمده و فقط اعتبارسنجی شکل JSON کافی نیست.
- Endpoint Revision همان Revision سالم و تأییدشده‌ای است که سرویس واقعاً ارائه می‌کند.
- پس از ثبت Intent، تغییر Assignment یا Revision نباید باعث بازنویسی Intent شود.

PR40 فعلاً ساخت Intent را به Assignment فعال و Job/Subscription محدود می‌کند، اما provenance و سلامت واقعی Endpoint را اثبات نمی‌کند.

### 5.2 ترتیب پیشنهادی اجرای آینده
پس از رفع Lease و اثبات منبع Endpoint، اتصال Runner باید با ترتیب زیر طراحی شود:
1. Claim Job با Lease زنده.
2. تعیین/بازیابی Assignment و Endpoint معتبر، بدون فرض وجود منابعی که هنوز ساخته نشده‌اند.
3. خواندن Intent موجود؛ در نبود آن، ساخت Payload و رمزگذاری.
4. درج یکتای Intent و Read-back برنده در رقابت یا نتیجهٔ مبهم.
5. Decrypt فقط از رکورد برنده و کنترل کامل هویت/AAD.
6. اجرای Issuer با همان UUID، Config و Idempotency Key ثابت.
7. در timeout یا قطع ارتباط، بازیابی همان Intent و تکرار همان درخواست.
8. Resolver ownership-scoped برای اثبات Credential و Assignment.
9. ثبت وضعیت issued در Intent تحت همان Lease زنده.
10. تکمیل Job با شرط Lease زنده و تمام invariants فعلی.
11. ارسال کانفیگ به Telegram فقط از مسیر مجاز و پس از تکمیل موفق؛ نه ذخیرهٔ plaintext در Outbox یا Job.

### 5.3 وضعیت‌های مبهم
- اگر Issuer ممکن است موفق شده باشد، Intent نباید حذف یا دوباره ساخته شود.
- اگر Lease منقضی شد، Runner قدیمی نباید Intent را mark-issued یا Job را settle کند.
- Runner جدید باید همان Intent را بازیابی کند و با Issuer idempotency نتیجه را Reconcile کند.
- اگر Assignment عوض شده باشد، Intent قدیمی نباید به Assignment جدید منتقل شود؛ مسیر Failover/Rotation قرارداد جداگانه می‌خواهد.

## 6. تصمیم اجرایی

**اتصال Job Runner به Intent Store در این مرحله انجام نشود.**

گام بعدی مناسب:
1. PR مستقل برای سخت‌گیری Lease در Complete/Retry و تست‌های انقضا؛
2. PR ممیزی/اثبات Endpoint provenance و health؛
3. پس از سبز شدن هر دو، طراحی PR اتصال Intent Store به Runner با تست Crash/Retry/Concurrency واقعی.

هیچ‌یک از موارد فوق مجوز اجرای Migration در محیط واقعی، ایجاد Secret، ساخت Worker/Assignment، فعال‌سازی Subscription، ارسال Telegram، افزودن Route/Relay، تغییر منابع Cloudflare یا Deploy نیست.
