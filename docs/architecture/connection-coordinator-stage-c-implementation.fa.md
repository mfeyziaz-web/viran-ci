# پیاده‌سازی Stage C: Admission Saga پیش از Relay

## وضعیت

این PR هماهنگ‌کننده داخلی بین دو Durable Object را پیاده‌سازی می‌کند. PR به‌صورت Draft باقی می‌ماند و هیچ مسیر عمومی یا Relay را فعال نمی‌کند.

## ترتیب عملیات

تابع `admitWorkerConnection` در `src/providers/worker-native/connection-admission-saga.ts` مراحل زیر را اجرا می‌کند:

1. اعتبارسنجی هویت‌ها، زمان‌ها و مقادیر اولیه.
2. مشتق‌سازی شناسه‌های ثابت اتصال، Quota Session، اولین Byte Grant و commandها از `admissionId`.
3. رزرو `pending` در Connection Coordinator با command ID و SHA-256 payload hash ثابت.
4. فراخوانی اتمیک `QuotaLedgerDO.admitSession` برای ایجاد Session و اولین Grant.
5. فعال‌سازی Coordinator با همان fencing token.
6. بازگرداندن نتیجه فقط پس از موفقیت هر دو دامنه.

این Saga تراکنش اتمیک بین دو DO ادعا نمی‌کند. اتمیک بودن فقط درون هر Durable Object برقرار است.

## Retry و بازیابی

- caller باید `admissionId` و تمام ورودی‌های زمانی را برای یک درخواست منطقی پایدار نگه دارد و در retry بدون تغییر ارسال کند.
- شناسه‌های Session و Grant از همان `admissionId` ساخته می‌شوند؛ تکرار `admitSession` با همان identity نتیجه قبلی را بازیابی می‌کند.
- command receiptهای Coordinator نتیجه قبلی reserve/activate/abort را برمی‌گردانند.
- اگر پاسخ یک عملیات نامعلوم باشد، Saga آن را شکست قطعی تلقی نمی‌کند و جبران را اجرا نمی‌کند؛ نتیجه `reconciliation_required` برمی‌گرداند تا همان درخواست با همان شناسه‌ها تکرار شود.
- اگر Quota به‌طور قطعی Admission را رد کند، فقط رزرو pending از مسیر `abortPending` جبران می‌شود.
- اگر فعال‌سازی Coordinator به‌طور قطعی رد شود، ابتدا `closeSession` اجرا می‌شود. Grant تسویه‌نشده `uncertain` می‌ماند و reserved bytes آزاد فرض نمی‌شود؛ سپس رزرو pending لغو می‌شود.
- اگر پاسخ جبران نامعلوم یا جبران ناموفق باشد، وضعیت برای reconciliation حفظ می‌شود.

## مرز Relay و اعتماد

- این تابع Relay را اجرا نمی‌کند، handoff انجام نمی‌دهد و payload عبور نمی‌دهد؛ نتیجه همه مسیرها `relayStarted: false` دارد.
- مقدار `relayHandoff: "not_started"` مدرک رمزنگاری‌شده نیست؛ assertion داخلی orchestrator مورد اعتماد است.
- این تابع هنوز از route، webhook، handler عمومی یا customer traffic فراخوانی نمی‌شود. نباید به endpoint عمومی متصل شود.
- تضمین فنی جلوگیری از payload تا پایان Admission و اتصال واقعی Auth/Relay متعلق به Stage D است.

## تست‌ها

`test/connection-admission-saga.test.ts` از دو Durable Object واقعی در محیط تست استفاده می‌کند و سناریوهای زیر را بررسی می‌کند:

- موفقیت و retry یکسان.
- رد قطعی Quota و abort کردن pending.
- گم‌شدن پاسخ Quota بعد از commit و بازیابی با retry.
- گم‌شدن پاسخ activation بعد از commit و بازیابی با retry.
- شکست قطعی activation، uncertain ماندن Grant و آزاد شدن فقط slot pending.
- اجرای هم‌زمان چند retry با شناسه یکسان.
- گم‌شدن پاسخ reserve بعد از commit و بازیابی با retry.

## محدوده تغییر

- هیچ binding جدیدی اضافه نمی‌شود.
- هیچ migration، namespace تولیدی، secret، Worker، route، Telegram webhook، cron یا deployment اضافه/فعال نمی‌شود.
- `concurrent_session_slots` همچنان telemetry-only است؛ این Saga هیچ ظرفیت واقعی یا سقف اتصال را ادعا نمی‌کند.
- PR جداگانه، Draft و ادغام‌نشده باقی می‌ماند.
