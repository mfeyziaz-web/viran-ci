# پیاده‌سازی Stage C: Saga پذیرش اتصال

## وضعیت

این PR هماهنگی نرم‌افزاری بین Connection Coordinator و Quota Ledger را در لایهٔ trusted orchestration اضافه می‌کند. این مرحله هنوز مسیر عمومی یا Relay ندارد و هیچ payloadی را عبور نمی‌دهد.

## ترتیب عملیات

1. اعتبارسنجی ورودی canonical و زمان‌بندی ثابت درخواست.
2. ساخت deterministic command ID و SHA-256 payload hash از درخواست ثابت.
3. رزرو `pending` در Connection Coordinator.
4. بررسی وضعیت جاری Coordinator؛ retry نباید snapshot قدیمی receipt را با وضعیت جاری اشتباه بگیرد.
5. اجرای `QuotaLedgerDO.admitSession` برای ایجاد Session و اولین Byte Grant در تراکنش داخلی Ledger.
6. بررسی هویت Session و Grant ایجادشده.
7. فعال‌سازی Coordinator با fencing token و command ID ثابت.
8. بازگرداندن `admitted` فقط پس از مشاهدهٔ وضعیت فعال و quota منطبق.

## بازیابی و جبران

- اگر پاسخ رزرو نامعلوم باشد، نتیجه `uncertain` است؛ caller باید همان درخواست کامل را دوباره ارسال کند.
- اگر نتیجهٔ Admission نامعلوم باشد، Ledger دوباره خوانده می‌شود. فقط وجود Session و Grant دقیقاً منطبق، اجازهٔ ادامه می‌دهد.
- اگر وضعیت Ledger قابل خواندن نباشد، pending slot حفظ می‌شود.
- اگر Ledger به‌طور قطعی Admission را رد کند و هیچ Session یا Grant با شناسه‌های درخواست وجود نداشته باشد، Saga می‌تواند pending را با `aborted` جبران کند.
- اگر فعال‌سازی Coordinator پاسخ نامعلوم بدهد، هیچ جبرانی اجرا نمی‌شود؛ ممکن است فعال‌سازی ثبت شده باشد.
- اگر فعال‌سازی به‌طور قطعی رد شود، ابتدا `closeSession` اجرا می‌شود. Grant تسویه‌نشده `uncertain` باقی می‌ماند و رزرو quota آزاد فرض نمی‌شود؛ سپس فقط در صورت اثبات وضعیت جاری `pending`، Coordinator با حالت مستقل `aborted` جبران می‌شود.
- هر وضعیت متناقض یا نامعلوم به `uncertain` ختم می‌شود و منابع به‌صورت حدسی آزاد نمی‌شوند.

## مرز اعتماد

`relayHandoff: "not_started"` یک assertion داخلی است، نه مدرک رمزنگاری‌شده. تابع Saga باید فقط از یک orchestrator مورد اعتماد و غیرعمومی فراخوانی شود. در این PR هیچ route یا handler عمومی برای آن ساخته نشده است. Stage D باید مرز قطعی عدم عبور payload تا پایان Admission را در مسیر واقعی Relay پیاده کند.

## شناسه‌ها و retry

Caller باید همان `requestId` و همان تمام مقادیر درخواست (از جمله زمان‌ها، fencing token، شناسه‌ها و مقدار Grant) را در retry حفظ کند. تغییر هرکدام به‌معنای درخواست جدید است و نباید به‌عنوان retry همان Saga تلقی شود. Command IDها و payload hashها به‌صورت deterministic تولید می‌شوند.

## تست‌ها

تست‌های مدل/ارکستریشن این موارد را پوشش می‌دهند:
- ترتیب reserve → quota admission → activate و retry idempotent.
- رد قطعی quota و abort امن pending.
- نامعلوم بودن هم‌زمان نتیجهٔ quota و read؛ حفظ pending.
- نامعلوم بودن پاسخ activation؛ عدم جبران حدسی.
- رد قطعی activation؛ uncertain کردن quota قبل از abort.
- تعارض هویت quota؛ عدم ادامهٔ Saga.

این تست‌ها قرارداد orchestration را با مدل‌های in-memory بررسی می‌کنند؛ تست‌های Stage B همچنان persistence و RPC خود Durable Objectها را پوشش می‌دهند.

## خارج از دامنه

- هیچ Relay، WebSocket/TCP bridge، auth route یا payload forwarding اضافه نشده است.
- هیچ binding یا migration تولیدی، namespace جدید، secret، webhook، cron یا deployment ایجاد/فعال نشده است.
- هیچ سقف یا ظرفیت واقعی برای `concurrent_session_slots` ادعا نمی‌شود.
- هیچ تغییری در حسابداری ظرفیت، billing یا entitlement مشتری ایجاد نشده است.
