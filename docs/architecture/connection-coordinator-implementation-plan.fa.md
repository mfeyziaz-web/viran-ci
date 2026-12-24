# برنامه مرحله‌ای پیاده‌سازی Connection Coordinator

**وضعیت:** برنامه طراحی؛ هنوز مجوز پیاده‌سازی runtime صادر نشده است.  
**مبنای تصمیم:** قرارداد چرخه اتصال و تصمیم‌های تأییدشده MVP.

## ۱. یافته‌های وضعیت فعلی کد

بازبینی شاخه تصمیم‌های MVP نشان می‌دهد:

- `src/index.ts` در حال حاضر `QuotaLedgerDO` و `ProvisionerReplayDO` را export می‌کند؛ Connection Coordinator هنوز وجود ندارد.
- مسیرهای عمومی فعلی شامل Telegram webhook، مسیر داخلی challenge و health هستند. مسیر احراز هویت VLESS/WebSocket و Relay کامل در entry point متصل نشده است.
- Quota Ledger داده‌های نشست سهمیه را با `assignmentId`، `workerId`، `sourceInstanceId` و `measurementEpoch` نگه می‌دارد؛ این داده‌ها به‌تنهایی مرجع اتصال زنده نیستند.
- در نتیجه، ساخت Coordinator به‌تنهایی یک مسیر قابل استفاده ایجاد نمی‌کند. پیش از پذیرش اتصال واقعی، باید زنجیره احراز هویت تا Relay و close به‌صورت عمودی و قابل آزمون متصل شود.

## ۲. مرز مسئولیت‌ها

### Connection Coordinator
- یک Durable Object با شناسه پایدار و canonical برای هر Worker.
- مرجع واحد وضعیت اتصال و slotهای اشغال‌شده آن Worker.
- ثبت idempotent فرمان‌ها، fencing، lease، pending expiry و close evidence.
- شمارش occupied از رکوردهای پایدار؛ شمارنده cache‌شده فقط مشتق و قابل بازسازی است.

### Quota Ledger
- مرجع سقف و مصرف بایت، Byte Grant و گزارش upload/download.
- مستقل از باز یا بسته بودن slot اتصال.
- close اتصال نباید گزارش مصرف دیررس یا تسویه Byte Grant را حذف کند.

### Relay و لایه احراز هویت
- احراز credential و Assignment فعال پیش از admission.
- عدم عبور payload پیش از تکمیل admission و صدور مجوز فعال‌سازی.
- گزارش قطعی پایان Relay با command identity پایدار.

## ۳. قرارداد داده پیشنهادی برای طراحی دقیق‌تر

هر رکورد اتصال حداقل باید این هویت immutable را نگه دارد:

- `connectionId`, `workerId`, `assignmentId`, `subscriptionId`
- `quotaSessionId`, `sourceInstanceId`, `measurementEpoch`
- `createdAtMs`, `state`, `pendingExpiresAtMs`
- `leaseExpiresAtMs`, `lastRenewedAtMs`
- `fencingToken`, `lastCommandId`, `closedAtMs` و مرجع مدرک پایان

هر فرمان lifecycle باید دارای `commandId`، نوع فرمان، payload hash و fencing معتبر باشد. استفاده مجدد از commandId با payload متفاوت باید conflict ایجاد کند.

این فهرست، قرارداد طراحی است؛ schema نهایی و الگوریتم نگهداری تاریخچه فرمان هنوز باید جداگانه بررسی شود.

## ۴. ترتیب پیاده‌سازی پیشنهادی

### مرحله A — قرارداد و مدل خالص
- تعریف state machine و transition table نسخه‌دار.
- تعریف ورودی/خروجی و خطاهای typed برای reserve، activate، renew، close، revoke و reconcile.
- تعریف occupied invariant و قواعد idempotency/fencing.
- تست‌های واحد بدون Cloudflare binding.

**معیار خروج:** همه transitionهای مجاز/غیرمجاز، retry و payload conflict تست شوند.

### مرحله B — Durable Object مستقل و تست‌پذیر
- پیاده‌سازی storage پایدار و تراکنش اتمیک در scope یک Worker.
- ساخت شناسه DO فقط از شناسه داخلی canonical Worker؛ نه نام یا داده ورودی مشتری.
- پیاده‌سازی reserve/activate/renew/close/revoke و read-only status.
- بازسازی occupied از رکوردها و تشخیص ناسازگاری.
- تست هم‌زمانی روی آخرین slot، restart، duplicate command و stale fencing.

**معیار خروج:** تست‌های رقابت و restart ثابت کنند هیچ slot دوباره‌شماری یا زودهنگام آزاد نمی‌شود.

### مرحله C — اتصال Saga به Quota Ledger
- ابتدا Coordinator pending را ثبت کند.
- سپس Quota Ledger admission/first grant را انجام دهد.
- Coordinator فقط با fencing معتبر active کند.
- اگر نتیجه DO دوم مبهم شد، reconciliation با شناسه‌های ثابت انجام شود؛ آزادسازی حدسی ممنوع.
- جبران failureها idempotent و قابل ممیزی باشد.

**معیار خروج:** crash injection بین هر دو مرحله و retryهای تکراری به نتیجه امن برسند.

### مرحله D — اتصال به احراز هویت و Relay
- تکمیل مسیر واقعی VLESS/WebSocket در entry point و احراز Assignment/credential.
- جلوگیری قطعی از عبور payload قبل از فعال‌سازی Coordinator.
- ثبت close از تمام مسیرهای normal close، error، timeout و abort.
- جلوگیری از پذیرش در نبود binding/سقف معتبر یا در وضعیت Coordinator ناسازگار.

**معیار خروج:** تست end-to-end ثابت کند هیچ payload قبل از admission عبور نمی‌کند و هر Relay پایان‌یافته مدرک close دارد.

### مرحله E — lease و reconciliation
- تمدید lease از source instance معتبر.
- تبدیل expiry به uncertain، نه closed.
- grace period و fencing برای جلوگیری از اثر source قدیمی.
- reconciliation قابل تکرار برای pending/uncertain/revoked.
- تست partition، restart، reconnect و گزارش دیررس.

**معیار خروج:** هیچ lease expiry یا heartbeat loss به‌تنهایی slot را آزاد نکند.

## ۵. سیاست ظرفیت تا زمان اثبات

- `concurrent_session_slots` تا تکمیل زنجیره واقعی و تست‌های فشار، reservable یا مبنای ادعای ظرفیت نخواهد بود.
- `assignment_commitment_slots` منبع سیاستی جدا باقی می‌ماند.
- هیچ مقدار ظرفیت از GB، مدت اشتراک، quota bytes، heartbeat، صف Relay یا تعداد quota session استنتاج نمی‌شود.
- operational limit نامعلوم یا stale باید پذیرش مبتنی بر ظرفیت را fail-closed کند.
- رزرو D1 فعلاً خارج از دامنه این برنامه است.

## ۶. دروازه‌های ایمنی و ترتیب PRها

1. PR برنامه و قراردادها (این PR) فقط مستندات است.
2. پس از بازبینی جداگانه، PR مستقل برای مدل خالص و تست‌ها.
3. سپس PR مستقل برای DO و تست‌های storage/concurrency.
4. سپس PR مستقل Saga و اتصال Quota Ledger.
5. سپس PR مستقل اتصال Relay و end-to-end.
6. lease/reconciliation و فعال‌سازی هر ظرفیت reservable فقط پس از اثبات و تأیید جداگانه.

هر مرحله Draft و ادغام‌نشده باقی می‌ماند تا تأیید صریح. موفقیت CI به‌تنهایی مجوز merge، deploy یا ایجاد منابع Cloudflare نیست.

## ۷. مواردی که پیش از کدنویسی باید دقیق شوند

- منبع canonical و lifecycle شناسه Worker برای نام‌گذاری DO.
- مدل نگهداری command dedupe و retention بدون رشد نامحدود storage.
- تعریف مدرک معتبر پایان Relay در تمام مسیرهای خطا.
- نحوه تولید و چرخش fencing token و measurement epoch.
- حدود API و احراز هویت داخلی بین Relay، Coordinator و Quota Ledger.
- سیاست رفتار در نبود operational limit معتبر.

## محدوده

این PR فقط مستندات است. هیچ runtime code، migration، binding، secret، namespace، Worker، route، webhook، cron، deployment یا منبع Cloudflare تغییر نمی‌کند.
