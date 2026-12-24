# قرارداد اجرایی سرویس Worker Failover

**وضعیت:** قرارداد اجرایی پیش از پیاده‌سازی؛ این سند کد اجرایی یا Migration نیست.  
**شاخه:** `develop`  
**وابستگی Schema:** `infrastructure-capacity-schema.draft.sql` و `core-platform-schema.integrated.draft.sql`

## 1. یافته ممیزی مخزن

در شاخه `develop` در زمان نگارش این سند، فایل‌های پایه برنامه مانند `package.json`، `wrangler.toml/jsonc`، `tsconfig.json` و `src/index.ts` وجود ندارند. مخزن در حال حاضر شامل قراردادهای معماری، DDLهای draft و آزمون‌های Python/SQLite است؛ بنابراین افزودن یک «سرویس اجرایی Worker» به‌عنوان تغییر کوچک در برنامه موجود ممکن نیست. پیش از اتصال واقعی باید runtime و قرارداد bindingها به‌صورت مستقل ایجاد شوند.

این سند مرز دقیق آن پیاده‌سازی را ثبت می‌کند تا کد آینده با Schema فعلی ناسازگار نشود.

## 2. قرارداد ورودی سرویس

تابع دامنه‌ای پیشنهادی:

```ts
requestWorkerFailover(env, {
  subscriptionId,
  failedAssignmentId,
  idempotencyKey,
  reasonCode,
  requestedAt
})
```

- درخواست فقط برای Subscription فعال و Assignment متعلق به همان Subscription پذیرفته می‌شود.
- Assignment مبدأ باید در وضعیت terminal باشد (`failed`، `ended` یا `revoked`)؛ یا در یک مسیر مهاجرت کنترل‌شده، داخل همان batch به وضعیت terminal منتقل شود.
- `idempotencyKey` از فراخواننده می‌آید و باید برای یک درخواست منطقی ثابت بماند.
- هیچ توکن Cloudflare یا داده محرمانه حساب در ورودی یا خروجی این سرویس قرار نمی‌گیرد.

## 3. مرحله خواندن و انتخاب نامزد

خواندن نامزدها خارج از batch انجام می‌شود؛ انتخاب نهایی صرفاً پیشنهاد است و به‌تنهایی ظرفیت را رزرو نمی‌کند.

نامزد فقط در صورت احراز تمام شرایط زیر eligible است:

1. Worker در وضعیت `active` باشد.
2. حساب والد فعال باشد.
3. برای هر resource موردنیاز Assignment مبدأ، Pool متناظر با همان `resource_type`، `unit` و `accounting_mode` وجود داشته باشد.
4. `operational_limit` هر Pool معلوم باشد؛ مقدار `NULL` به معنی عدم صلاحیت تخصیص است.
5. Pool در وضعیت over-capacity نباشد و headroom محاسبه‌شده برای مقدار موردنیاز کافی باشد.
6. ظرفیت از فرمول متناسب با حالت حسابداری محاسبه شود:
   - `measured`: `consumed_amount + reserved_amount`
   - `commitment`: `committed_amount + reserved_amount`
7. سلامت سرویس با شواهد تازه تأیید شود؛ صرفاً وضعیت `active` بدون بررسی freshness کافی نیست.

### رتبه‌بندی

- سلامت و کیفیت سرویس معیار اصلی است.
- headroom واقعی و محدودیت‌های عملیاتی معیار بعدی‌اند.
- تعادل حساب‌ها فقط معیار ثانویه و tie-breaker است.
- هیچ وزن عددی یا آستانه ساختگی در این مرحله تثبیت نمی‌شود.

**شکاف داده‌ای:** جدول `workers` فعلی آخرین heartbeat، آخرین بررسی سرویس، آخرین موفقیت و شمارنده شکست‌های متوالی را دارد؛ اما تاریخچه latency، نرخ موفقیت در یک پنجره زمانی و کیفیت پایدار را نگه نمی‌دارد. تا زمانی که این telemetry اضافه نشود، رتبه‌بندی «کیفیت واقعی» قابل ادعا نیست. پیاده‌سازی باید این محدودیت را صریحاً حفظ کند و برای نامزد فاقد شواهد سلامت تازه، fail closed باشد.

## 4. قرارداد اتمیک D1

تمام نوشتن‌های وابسته باید در **یک** فراخوانی `env.DB.batch([...])` با prepared statements انجام شوند. در D1، batch به‌ترتیب اجرا و به‌صورت یک تراکنش اتمیک commit می‌شود؛ شکست هر statement یا commit، کل batch را rollback می‌کند. نباید `BEGIN`، `COMMIT` یا `ROLLBACK` دستی داخل binding اجرا شود.

ترتیب منطقی statements:

1. ایجاد Selection Decision با شناسه قطعی و پایدار برای درخواست idempotent.
2. ثبت فهرست Candidateها و دلیل رد/رتبه هر نامزد.
3. ایجاد Assignment جایگزین با `generation = previous_generation + 1` و وضعیت `provisioning`.
4. ایجاد Reservation و Reservation Items برای همان منابع و مقادیر لازم Assignment قبلی.
5. درج Reserve Event برای هر Item؛ Trigger باید سلامت Worker، معلوم‌بودن ظرفیت و headroom را دوباره در لحظه نوشتن بررسی کند.
6. انتقال Reservation به `committed` با رویدادهای حسابداری لازم برای Poolهای commitment؛ measured reservation در حالت رزرو باقی می‌ماند.
7. انتقال Assignment مبدأ به وضعیت terminal، اگر هنوز terminal نشده باشد؛ Trigger موجود ظرفیت باقیمانده آن را آزاد می‌کند.
8. فعال‌کردن Assignment جایگزین؛ Trigger موجود تطابق Decision، Worker فعال و ظرفیت ثبت‌شده را کنترل می‌کند.
9. ثبت نتیجه/رخداد Outbox برای اعلان مدیر و ادامه provisioning، در همان مرز اتمیک یا در یک Outbox مستقل و idempotent.

اگر هر مرحله شکست بخورد، هیچ Decision، Assignment، Reservation یا تغییر شمارنده نیمه‌کاره‌ای نباید باقی بماند.

## 5. رقابت، تکرار و retry

- قید یکتای Assignment فعال برای هر Subscription آخرین محافظ در برابر دو Failover هم‌زمان است.
- قیدهای یکتای `worker_assignments.idempotency_key`، `capacity_reservations.idempotency_key` و شناسه قطعی Decision از ایجاد دوباره رکورد در retry جلوگیری می‌کنند.
- Candidate ممکن است بین مرحله خواندن و batch از سلامت بیفتد یا ظرفیتش مصرف شود؛ Triggerهای دیتابیس باید در batch آن را رد کنند. در این حالت سرویس باید candidate بعدی را انتخاب و یک batch تازه با همان درخواست منطقی اجرا کند.
- خطای unique فعال‌بودن Assignment باید به معنی «درخواست رقیب برنده شده یا وضعیت تغییر کرده» تفسیر و با خواندن مجدد وضعیت reconcile شود؛ نباید کورکورانه دوباره Assignment ساخته شود.
- خطای timeout پس از ارسال batch مبهم است؛ قبل از retry، وضعیت با همان idempotency key از D1 خوانده شود. پاسخ timeout به‌تنهایی اثبات rollback نیست.

## 6. نکته مهم درباره ترتیب failover

برای انتقال از Assignment فعال، رزرو جایگزین باید پیش از terminal کردن مبدأ انجام شود تا در صورت کمبود ظرفیت، اتصال موجود بی‌دلیل از دست نرود. سپس در همان batch، مبدأ terminal و جایگزین active می‌شود. قید یکتای active اجازه نمی‌دهد هر دو هم‌زمان active باشند.

برای Assignmentی که قبلاً به‌علت خرابی Worker terminal شده، Trigger قبلی ظرفیت مبدأ را آزاد کرده است؛ سرویس فقط رزرو و فعال‌سازی مقصد را انجام می‌دهد.

## 7. آزمون‌های پذیرش runtime

1. انتخاب Worker با کیفیت/سلامت بهتر، حتی اگر حساب آن از نظر تعداد مشتری متعادل نباشد.
2. رد Worker با heartbeat یا service check قدیمی.
3. رد ظرفیت `NULL` و over-capacity.
4. رد headroom ناکافی برای حتی یکی از چند resource موردنیاز.
5. موفقیت انتقال چند Pool با هر دو accounting mode.
6. rollback کامل در صورت شکست Reserve Event، Commit یا Activate.
7. دو درخواست موازی برای یک Subscription؛ فقط یک Assignment فعال و یک مجموعه رزرو.
8. retry با همان idempotency key؛ بدون Decision/Assignment/Reservation مضاعف.
9. timeout مبهم و reconciliation قبل از retry.
10. شکست Worker مقصد بعد از انتخاب و قبل از batch؛ انتخاب نامزد بعدی بدون نشت رزرو.
11. ثبت failure report و Outbox بدون ارسال تکراری اعلان.
12. آزمون روی D1 آزمایشی و تست runtime محلی؛ موفقیت SQLite به‌تنهایی اثبات رفتار runtime یا رقابت واقعی D1 نیست.

## 8. مرز استقرار

این قرارداد هیچ Worker، D1، KV، Queue، Secret، Route یا Domain جدیدی ایجاد نمی‌کند و مجوز تغییر منابع موجود حساب Cloudflare نیست. پیاده‌سازی بعدی ابتدا به‌صورت source و تست محلی در GitHub انجام می‌شود؛ binding به دیتابیس آزمایشی یا استقرار فقط در مرحله جداگانه و با کنترل صریح انجام خواهد شد.
