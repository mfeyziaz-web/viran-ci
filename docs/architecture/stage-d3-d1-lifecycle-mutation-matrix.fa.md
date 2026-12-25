# ممیزی مسیرهای تغییر وضعیت D1 برای پروتکل Admission Gate

**نسخه مبنا:** `11a25b5e59c388f4e83862bbf53842d7a1361922` (سر PR #93)  
**هدف:** شناسایی مسیرهای مستقیم D1، Triggerها و پردازش‌های زمان‌بندی‌شده‌ای که وضعیت Subscription، Assignment، Worker، Credential یا رزرو سهمیه را تغییر می‌دهند.  
**نوع تغییر:** فقط مستندات و ممیزی؛ این سند مجوز پیاده‌سازی Gate، تغییر SQL، Migration یا Runtime نیست.

## 1. خلاصه اجرایی

در نسخه مبنا، Admission Gate هنوز در `src/index.ts` یا مسیرهای D1 معرفی نشده است. تغییرات چرخه‌عمر از چند مرز مستقل عبور می‌کنند:

1. سرویس تعلیق اشتراک، Assignment و Credential را مستقیماً در یک D1 batch لغو می‌کند.
2. Failover، Assignment جایگزین را ایجاد و فعال می‌کند و Assignment قبلی را در همان D1 batch خاتمه می‌دهد.
3. Trigger سلامت Worker می‌تواند Assignmentهای چند اشتراک را مستقیماً `failed` کند.
4. Triggerهای مصرف/تسویه می‌توانند شمارنده‌های سهمیه را تغییر دهند و در مسیر مصرف جریانی، Subscription را `exhausted` کنند.
5. زمان‌بند Worker، Projection رویدادهای Quota و بازسازی وضعیت زیرساخت را اجرا می‌کند؛ این‌ها باید از هم تفکیک شوند.

بنابراین اضافه‌کردن Gate فقط به مسیر تعلیق یا Failover کافی نیست. هر مسیر lifecycle و هر Triggerی که پیش از Gate وضعیت مؤثر را تغییر دهد باید در پروتکل نهایی پوشش داده شود.

## 2. ماتریس نویسندگان مستقیم D1

| مسیر / فایل | جداول و تغییرات | کنترل موجود | ارتباط با Gate / ریسک |
|---|---|---|---|
| `src/services/commerce-provisioning-intake.ts` | ایجاد Subscription با وضعیت `pending_provision`؛ ایجاد Job؛ تغییر Order از `paid` به `provisioning` | درج‌ها با `INSERT OR IGNORE`؛ Job و Outbox شناسه‌های idempotent دارند | هنوز Assignment یا Gate ایجاد نمی‌شود. ایجاد Subscription باید در طراحی lifecycle به‌عنوان وضعیت اولیه لحاظ شود. |
| `src/services/subscription-operator-transitions.ts` | Assignmentهای `provisioning/active/draining` به `revoked`؛ Quota Leaseهای فعال به `revoked`؛ Credentialهای فعال به `revoked`؛ Subscription از `active` به `suspended` | بررسی permission و وضعیت اولیه؛ batch ترتیبی؛ شرط `status='active'` برای تغییر Subscription | **Gate/DO فراخوانی نمی‌شود.** D1 قبل از هر تأیید Gate، Assignment و Credential را تغییر می‌دهد. لغو Lease در D1 اثبات تسویه Grant یا بستن Coordinator نیست. |
| `src/services/worker-failover.ts` | ایجاد Assignment نسل جدید در `provisioning`؛ رزرو/commit ظرفیت؛ Assignment قبلی به `failed`؛ Assignment جدید به `active` | شناسه‌ها و idempotency key؛ Trigger ظرفیت و سلامت Worker برای فعال‌سازی failover | **CAS نهایی Subscription و Assignment منبع کافی نیست.** batch فعال‌سازی هدف، شرط نهایی `subscriptions.status='active'` و تطبیق دقیق status/generation منبع را در همان guard فعال‌سازی اثبات نمی‌کند. |
| `src/services/active-credential-issuance.ts` | Credential قبلی به `rotated`؛ درج Credential جدید `active`؛ درج Lookup Hash | بررسی مجدد Subscription، Assignment، Worker و Account؛ fingerprint و idempotency؛ batch اتمیک D1 | مسیر صدور، Assignment/Worker مشخص را مقید می‌کند؛ اما Gate lifecycle یا fencing اتصال‌های موجود را مدیریت نمی‌کند. |
| `src/services/wallet-checkout.ts` و `src/services/order-operator-transitions.ts` | تغییر وضعیت Order در پرداخت و شروع Provisioning | شرط وضعیت قبلی و وجود Ledger transaction معتبر | وضعیت Order است، نه مجوز مستقل برای اتصال؛ نباید به‌جای Admission Gate استفاده شود. |
| `src/services/commerce-provisioning-job-runner.ts` | Claim، retry، completion یا dead شدن Job | lock token، deadline، attempt count و transition guards | در این مسیر بررسی‌شده، Job Runner وضعیت Subscription یا Assignment را تغییر نمی‌دهد. |
| `src/services/quota-ledger-outbox-projection.ts` | درج/به‌روزرسانی `quota_leases`؛ رویداد uncertain یا revoked | تطبیق هویت کامل Grant/Session و inbox payload hash؛ claim token | Projection وضعیت Grant در D1 است؛ revoked/uncertain به‌تنهایی به معنی آزادشدن رزرو یا بسته‌شدن Coordinator نیست. |
| `src/services/cloudflare-worker-resource-provisioning.ts`، `cloudflare-worker-version-upload.ts`، `cloudflare-worker-deployment.ts` و reconciliationهای متناظر | تغییر `workers.infrastructure_state`، شناسه‌های Cloudflare و version/deployment metadata | شرط وضعیت قبلی، account/worker identity و operation state | این تغییرها وضعیت زیرساخت‌اند؛ در مسیرهای بررسی‌شده `workers.status` را تغییر نمی‌دهند و جایگزین lifecycle health transition نیستند. |

### نکات مهم درباره مسیرهای مستقیم

- تعلیق فعلی یک D1 batch واحد است، اما این اتمیک‌بودن فقط در D1 است؛ آن را به تراکنش اتمیک میان D1 و Durable Objects تعبیر نکنیم.
- Failover فعلی، Assignment جایگزین را فعال می‌کند و سپس notification outbox می‌سازد. شرط فعال‌سازی Trigger برای failover، Worker سالم و capacity committed را بررسی می‌کند؛ وضعیت فعال Subscription را در همان Trigger بررسی نمی‌کند.
- صدور Credential، کنترل‌های D1 خوبی برای هویت Assignment دارد؛ این کنترل‌ها به‌تنهایی جلوی رقابت lifecycle با Admission در DO را نمی‌گیرند.

## 3. ماتریس Triggerهای مؤثر

### 3.1 Subscription و سهمیه

| Migration / Trigger | اثر | محدودیت یا ملاحظه |
|---|---|---|
| `0004_subscription_transition_guards.sql: trg_subscriptions_status_transition_guard` | انتقال وضعیت Subscription را محدود می‌کند؛ از جمله `active → exhausted/expired/suspended/cancelled` و `suspended → active/exhausted/expired/cancelled` | مجازبودن transition به معنی هماهنگی با Gate یا DO نیست. |
| `0004: trg_subscription_suspend_requires_safe_shutdown` | تعلیق مستقیم Subscription فعال را تا وقتی Assignment زنده وجود دارد رد می‌کند | سرویس تعلیق ابتدا Assignmentها را در batch به `revoked` تغییر می‌دهد؛ سپس Trigger اجازه تغییر Subscription را می‌دهد. Gate در این ترتیب حضور ندارد. |
| `0004: trg_subscription_reactivation_requires_ready_service` | بازفعال‌سازی از `suspended` را به حفظ entitlementهای تجاری محدود می‌کند | آماده‌بودن Gate یا اعتبار نسل Assignment را اثبات نمی‌کند. |
| `0009_quota_unified_reservation_v3.sql` و اصلاح بعدی `0019`/`0021` | درج Quota Lease، `subscriptions.reserved_bytes` را افزایش می‌دهد؛ اعتبار Subscription و پنجره زمانی بررسی می‌شود | این افزایش رزرو، admission gate نیست. نسخه نهایی Trigger درج Lease باید از زنجیره migration خوانده شود، نه فقط تعریف اولیه. |
| `0009: trg_usage_batch_validation_apply` (نسخه stream) | پس از اعتبارسنجی Usage Batch، `used_bytes` افزایش و `reserved_bytes` کاهش می‌یابد؛ در رسیدن به quota، Subscription می‌تواند `exhausted` شود | این مسیر Triggerمحور است و در کد سرویس ingestion، UPDATE مستقیم Subscription دیده نشد. اگر Gate انتخاب شود، اثر این Trigger بر پذیرش اتصال جدید باید در پروتکل lifecycle پوشش داده شود. |
| `0009: trg_quota_do_settlement_apply` | تسویه Grant، `used_bytes` و `reserved_bytes` Subscription را تغییر می‌دهد و Lease را نهایی می‌کند | خود این Trigger در تعریف بررسی‌شده، status اشتراک را به `exhausted` تغییر نمی‌دهد؛ نباید این رفتار را از افزایش شمارنده‌ها فرض کرد. |
| `0009: trg_quota_stream_finalization_apply` | رزرو باقی‌مانده stream را از Subscription آزاد و Lease را نهایی می‌کند | آزادسازی حسابداری است، نه بستن اتصال یا Gate. |

### 3.2 Assignment و Worker

| Migration / Trigger | اثر | محدودیت یا ملاحظه |
|---|---|---|
| `0001_initial_schema.sql: trg_worker_assignments_valid_transition` | انتقال‌های مجاز Assignment را محدود می‌کند | فقط state machine D1 را کنترل می‌کند؛ Gate/Coordinator را فراخوانی نمی‌کند. |
| `0001: trg_failover_activation_requires_committed_capacity` | فعال‌سازی Assignment با `operation_type='failover'` را به Worker سالم، تصمیم متناظر و ظرفیت committed مقید می‌کند | guard فعلی شرط صریح `subscriptions.status='active'` ندارد؛ این نقص با CAS سرویس نیز باید پوشش داده شود. |
| `0001: trg_worker_terminal_health_fails_assignments` | پس از تغییر Worker به `unhealthy/disabled/deleted`، تمام Assignmentهای `provisioning/active/draining` آن Worker را مستقیماً `failed` می‌کند | **مسیر قطعی دورزننده Gate.** یک تغییر وضعیت Worker می‌تواند چند Subscription را هم‌زمان تحت تأثیر قرار دهد. |
| `0001: trg_worker_assignment_terminal_release_capacity` | با terminal شدن Assignment، رویدادهای release ظرفیت را ثبت و Reservation را `released` می‌کند | فقط ظرفیت D1 را آزاد می‌کند؛ نه Grant را settle می‌کند و نه Coordinator slot را می‌بندد. |

### 3.3 Credential

- `0011_credential_assignment_binding.sql` و نسخه تقویت‌شده در `0012_idempotent_credential_issuance.sql`، درج Credential فعال را به Subscription، Assignment، Worker و Account فعال مقید می‌کنند.
- Triggerهای immutability، اتصال Credential به Assignment/Worker و هویت idempotency را ثابت نگه می‌دارند.
- این Triggerها مسیر لغو/چرخش Credential را به Gate متصل نمی‌کنند و درباره اتصال‌های Relay موجود تصمیم نمی‌گیرند.

## 4. مسیرهای زمان‌بندی‌شده و Projection

در `src/index.ts`، handler زمان‌بندی‌شده سه کار را اجرا می‌کند:

1. `dispatchQuotaOutboxScheduler`: رویدادهای Quota Ledger را به Projection D1 می‌رساند. Projection می‌تواند Lease را به `uncertain` یا `revoked` ببرد؛ settlement/finalization نیز از طریق Triggerهای حسابداری روی شمارنده‌های Subscription اثر می‌گذارد.
2. `dispatchWorkerFailoverNotificationBatch`: اعلان‌های failover را ارسال می‌کند؛ در مسیر بررسی‌شده نویسنده وضعیت Subscription/Assignment نیست.
3. `dispatchDueWorkerInfrastructureReconciliations`: عملیات زیرساخت Worker را با Cloudflare تطبیق می‌دهد و `infrastructure_state`/metadata را به‌روزرسانی می‌کند؛ این مسیر در فایل‌های بررسی‌شده `workers.status` را تغییر نمی‌دهد.

در مسیرهای زمان‌بندی‌شده بررسی‌شده، پردازش مستقلی که صرفاً با رسیدن `expires_at`، Subscription را به `expired` تبدیل کند شناسایی نشد. این مشاهده به معنی اثبات نبود چنین writer در تمام سامانه‌های بیرونی یا نسخه‌های دیگر نیست.

همچنین `src/services/quota-ledger-outbox-dispatcher.ts` به‌تنهایی dispatcher داخلی است؛ باید آن را با scheduler واقعی در `src/index.ts` اشتباه نگیریم.

## 5. وضعیت نویسندگان بر اساس موجودی فعلی

| دامنه | نویسنده/مسیر مشاهده‌شده | نتیجه ممیزی |
|---|---|---|
| Subscription status | سرویس تعلیق؛ Trigger مصرف stream | حداقل دو مسیر تغییر وضعیت وجود دارد؛ هر دو باید با Gate هماهنگ شوند. |
| Subscription counters | Triggerهای Lease، Usage، Grant settlement و stream finalization | حسابداری D1 مستقل از Coordinator است؛ نباید آزادسازی/تسویه را از تغییر شمارنده‌ها حدس زد. |
| Assignment status | تعلیق؛ Failover؛ Trigger سلامت Worker | سه مسیر مستقیم/غیرمستقیم مشخص؛ Trigger سلامت Worker باید در طراحی Gate بازنگری شود. |
| Worker status | در سرویس‌های بررسی‌شده writer مستقیم `workers.status` پیدا نشد؛ Trigger سلامت به تغییر آن واکنش نشان می‌دهد | منبع تغییر status هنوز باید با مسیرهای بیرونی/مدیریتی و تمام writerهای احتمالی تطبیق نهایی شود. |
| Worker infrastructure state | سرویس‌های provision/upload/deploy و reconciliation | این state از health status جداست؛ نباید به‌عنوان terminal health تلقی شود. |
| Credential status | تعلیق و چرخش Credential | هر دو در D1 انجام می‌شوند؛ اتصال فعال Relay به‌صورت خودکار با این تغییرات بسته نمی‌شود. |
| Quota Lease status | Projection رویدادهای Grant و Triggerهای حسابداری | وضعیت Lease و نگهداشت رزرو با وضعیت Coordinator جدا هستند. |

## 6. الزامات تکمیلی برای طراحی Gate

قبل از هر پیاده‌سازی، پروتکل نهایی باید این موارد را حل کند:

1. **تعلیق/لغو:** Gate باید پیش از تغییر نهایی Subscription و Assignment بسته شود؛ unknown outcome نباید به موفقیت یا آزادسازی تبدیل شود.
2. **Failover:** فعال‌سازی Assignment جدید باید با Subscription revision/admission epoch و نسل دقیق Assignment منبع/هدف هماهنگ باشد.
3. **Worker terminal health:** Trigger فعلی نباید Assignmentها را پیش از هماهنگی Gate به `failed` تبدیل کند. گزینه طراحی قابل بررسی، ثبت lifecycle intent/outbox و اجرای orchestration جداگانه برای هر Subscription است؛ این فقط پیشنهاد طراحی است.
4. **Usage exhaustion:** مسیر stream که Subscription را در Trigger به `exhausted` می‌برد باید با بسته‌شدن Gate برای Admissionهای جدید هماهنگ شود. ترتیب بین ثبت قطعی مصرف و بسته‌شدن Gate باید خطی‌سازی و آزمون شود.
5. **Grant settlement:** تسویه Grant، آزادسازی رزرو، بستن Coordinator و بستن Gate چهار مفهوم مستقل‌اند؛ هیچ‌کدام نباید از دیگری استنتاج شود.
6. **Expiry:** اگر انقضای زمانی باید وضعیت D1 را تغییر دهد، نویسنده/زمان‌بند آن و پروتکل Gate باید جداگانه مشخص شود.
7. **Credential rotation/revoke:** تصمیم درباره اتصال‌های از قبل فعال باید صریح باشد؛ تغییر Credential به‌تنهایی اثبات قطع Relay نیست.
8. **CAS و fencing:** تمام writerهای lifecycle باید revision/generation و state مورد انتظار را در همان mutation نهایی کنترل کنند؛ خواندن اولیه و recheck غیراتمیک کافی نیست.

## 7. آزمون‌های ضروری پیش از Runtime

- تعلیق در رقابت با beginAdmission؛ هر دو ترتیب ممکن باید تنها یک برنده خطی‌سازی‌شده داشته باشند.
- Failover هم‌زمان با suspend؛ Assignment هدف نباید پس از بسته‌شدن/تعلیق Subscription فعال شود.
- دو failover هم‌زمان یا stale failover worker؛ نسل قدیمی نباید Gate جدید را باز کند.
- تغییر terminal health یک Worker با چند Subscription؛ هیچ Assignment نباید قبل از lifecycle barrier مربوط به همان Subscription تغییر وضعیت دهد.
- Usage batch که quota را دقیقاً تمام می‌کند در رقابت با Admission جدید.
- Grant settlement و stream finalization در برابر suspend/revoke؛ شمارنده‌ها و رزروها نباید دوبار تغییر کنند.
- Worker infrastructure reconciliation در برابر health transition؛ تغییر `infrastructure_state` نباید به‌اشتباه Gate را باز یا بسته کند.
- Credential rotation/revoke هنگام اتصال فعال؛ رفتار اتصال موجود باید مطابق سیاست مصوب باشد.
- unknown D1/DO response، replay، stale fencing token و صفر بودن تعداد ردیف‌های تغییرکرده.
- اثبات اینکه هیچ Trigger یا scheduler قدیمی lifecycle را خارج از پروتکل نهایی تغییر نمی‌دهد.

## 8. محدوده و محدودیت ممیزی

این سند بر درخت فایل و نسخه مشخص‌شده در بالا، زنجیره Migrationهای موجود تا `0054` و مسیرهای منبعی که در ماتریس نام برده شده‌اند متکی است. موارد زیر عمداً ادعا نشده‌اند:

- این‌که تمام writerهای ممکن در سامانه‌های بیرونی یا حساب‌های Cloudflare شناسایی شده‌اند؛
- این‌که تغییر status در Worker از یک منبع مشخص و واحد می‌آید؛
- این‌که Gate پیشنهادی PR #92 انتخاب نهایی شده است؛
- این‌که تغییر وضعیت D1، Grant settlement یا آزادسازی Coordinator را اثبات می‌کند.

**هیچ Runtime، SQL/DDL، Migration، binding، secret، route، webhook، scheduler، Cloudflare resource یا production activation در این تغییر اضافه نشده است.**
