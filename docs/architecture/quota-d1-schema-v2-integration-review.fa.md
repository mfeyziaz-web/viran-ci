# بازبینی یکپارچه طرح Schema نسخه ۲ سهمیه و تسویه DO→D1

**وضعیت:** بازبینی طراحی؛ سند اجرایی یا Migration نیست.  
**شاخه مبنا:** `develop`  
**دامنه:** یکپارچه‌سازی طرح DDL Lease، ماشین حالت انقضا، قرارداد Outbox و رفتار واقعی سرویس‌ها/Triggerها.  
**مرز:** هیچ Runtime code، Migration، تست، Binding یا منبع Cloudflare تغییر نمی‌کند.

## 1. نتیجه بازبینی

اسناد قبلی اجزای لازم را پوشش داده‌اند، اما پیش از نوشتن Migration باید چهار موضوع به‌صورت یک طراحی واحد حل شوند:

1. وضعیت عملیاتی Lease، وضعیت گزارش‌دهی و وضعیت رزرو سه مفهوم مستقل‌اند؛ نباید با یک ستون یا از روی `remaining_bytes` استنتاج شوند.
2. Triggerهای فعلی Migrationهای `0001` و `0004` و سرویس `suspendSubscription` هنوز رزرو را با `remaining_bytes` و فرض «رزرو در پایان عملیات صفر می‌شود» مدیریت می‌کنند. این منطق با نگهداری رزرو Grant نامطمئن سازگار نیست.
3. Endpoint فعلی Data Plane هنوز `reporting_mode` و هویت مورد انتظار Stream را از روی Lease کنترل نمی‌کند؛ جداسازی دو مسیر فقط با ساخت جدول Inbox کافی نیست.
4. Outbox فعلی برای eventهایی با نام `grant.issued` و `grant.settled` هنوز snapshot عمومی Ledger می‌نویسد، نه payload دامنه‌ای همان رویداد. نوع رویداد به‌تنهایی تضمین نمی‌کند payload هم event-specific باشد.

بنابراین ساخت Dispatcher یا Migration اجرایی هنوز مجاز نیست.

## 2. منابع واقعی بررسی‌شده

- `migrations/0001_initial_schema.sql`
- `migrations/0004_subscription_transition_guards.sql`
- `migrations/0007_usage_stream_identity.sql`
- `migrations/0008_usage_stream_identity_immutability.sql`
- `src/services/data-plane-usage-ingestion.ts`
- `src/services/subscription-operator-transitions.ts`
- `src/providers/worker-native/quota-ledger-model.ts`
- `src/providers/worker-native/quota-ledger-do.ts`
- اسناد `quota-lease-d1-ddl-state-design`، `quota-lease-expiry-grace-reconciliation-state-machine`، `quota-outbox-d1-event-contract` و ممیزی‌های قبلی.

## 3. مدل نهایی پیشنهادی: سه محور مستقل Lease

### 3.1 وضعیت عملیاتی `status`

این محور فقط می‌گوید Lease از نظر دسترسی/استفاده در چه وضعی است:

- `active`: استفاده جدید مجاز است.
- `closed`: به‌صورت عادی بسته شده؛ استفاده جدید مجاز نیست.
- `exhausted`: Grant/Lease از نظر حجم قابل استفاده تمام شده است.
- `expired`: زمان مجاز استفاده پایان یافته است.
- `revoked`: دسترسی به علت لغو یا Failover بسته شده است.

افزودن `closed` به CHECK وضعیت فعلی برای بستن عادی یک Grant با مصرف نهایی کمتر از سقف لازم است؛ نباید Grant نیمه‌مصرف‌شده را به‌اشتباه `exhausted` نامید. وضعیت عملیاتی پس از دریافت گزارش دیررس تغییر معکوس نمی‌کند: اگر Lease قبلاً `expired` یا `revoked` بوده، همان وضعیت حفظ می‌شود.

### 3.2 وضعیت گزارش‌دهی `reporting_state`

این محور کامل بودن گزارش مصرف را نشان می‌دهد:

- `pending`: گزارش نهایی/Watermark هنوز تعیین تکلیف نشده است.
- `uncertain`: گزارش یا ترتیب/کامل بودن آن نامعلوم است؛ نیازمند reconciliation.
- `finalized`: گزارش نهایی معتبر پذیرفته و حسابداری کامل شده است.
- `quarantined`: داده متعارض یا خارج از سیاست؛ بدون اثر حسابداری خودکار.
- `not_applicable`: فقط برای Leaseهای legacy که مالکیت/هویت گزارش آن‌ها قابل اثبات نیست.

برای `data_plane_stream`، finalized فقط بعد از Watermark و تطبیق sequence/counters است. برای `quota_do_final`، finalized فقط پس از settlement نهایی Grant است. رویداد `uncertain` هرگز به‌تنهایی رزرو را آزاد نمی‌کند.

### 3.3 وضعیت رزرو `reservation_state` و مبلغ باقیمانده

- `held`: مبلغ `reservation_held_bytes` هنوز در `subscriptions.reserved_bytes` محاسبه می‌شود.
- `released`: هیچ مبلغی از این Lease در رزرو Subscription باقی نمانده است.
- `not_applicable`: legacy؛ مبلغ قابل اتکای مستقل برای این Lease وجود ندارد.

ستون `reservation_held_bytes` باید مستقل از `remaining_bytes` باشد:
- `held` ⇒ مقدار عددی مثبت و قابل اثبات.
- `released` ⇒ مقدار صفر.
- `not_applicable` ⇒ مقدار NULL.

دلیل جداسازی: با revoke یا expiry ممکن است دسترسی بسته شود و `remaining_bytes` صفر شود، اما Grant نامطمئن هنوز از نظر حسابداری رزرو نگه داشته باشد. برعکس، ممکن است رزرو به‌طور قطعی آزاد شده باشد، ولی گزارش دیررس مجاز هنوز برای ثبت مصرف تاریخی برسد.

## 4. ستون‌های پیشنهادی برای Lease جدید

افزودن ستون‌ها به `quota_leases` به‌صورت additive:

| ستون | کاربرد |
|---|---|
| `reporting_mode` | `data_plane_stream` یا `quota_do_final`؛ immutable |
| `session_id` | هویت Session صادرکننده Grant |
| `source_instance_id` | هویت منبع اندازه‌گیری مورد انتظار |
| `measurement_epoch` | نسل/دوره اندازه‌گیری مورد انتظار |
| `reporting_cutoff_at` | آخرین زمان دریافت خودکار گزارش |
| `reporting_state` | وضعیت کامل بودن گزارش |
| `reservation_state` | وضعیت مستقل رزرو |
| `reservation_held_bytes` | مبلغ رزرو باقی‌مانده متعلق به همین Lease |
| `reservation_released_at` | زمان آزادسازی نهایی، در صورت وقوع |

قواعد:
- برای Lease جدید، `reporting_mode`، Session identity، cutoff و وضعیت‌های حسابداری باید مقدار صریح داشته باشند.
- ستون‌های identity و `reporting_mode` بعد از صدور immutable هستند.
- Leaseهای قدیمی با مقدارهای legacy/NULL به‌صورت حدسی backfill نمی‌شوند؛ تا reconciliation از Dispatch خودکار و هر دو مسیر گزارش‌دهی جدید خارج می‌مانند.
- مقدار grace در زمان صدور snapshot می‌شود و تغییر تنظیمات، cutoff Lease قبلی را عوض نمی‌کند.
- مقدار `late_report_grace_seconds` هنوز تصویب نشده؛ در Migration نباید عدد دلخواه hardcode شود.

## 5. قواعد حسابداری دو مسیر

### 5.1 `data_plane_stream`

- صدور: `reservation_held_bytes = granted_bytes` و `subscriptions.reserved_bytes += granted_bytes`.
- هر Batch معتبر: مصرف واقعی به `used_bytes` افزوده و همان مقدار یک‌بار از `reservation_held_bytes` و `reserved_bytes` کم می‌شود.
- پایان Stream: فقط پس از Watermark معتبر، کامل بودن sequence و تطبیق مجموع Upload/Download، مانده `reservation_held_bytes` آزاد می‌شود.
- expiry به‌تنهایی آزادسازی نیست؛ گزارش در grace فقط با `observed_at <= expires_at` و `received_at <= reporting_cutoff_at` قابل پذیرش خودکار است.
- Sequence در MVP برای هر Lease یکتا می‌ماند؛ تغییر epoch/source مجوز استفاده مجدد از sequence نیست.

### 5.2 `quota_do_final`

- صدور: یک Lease با `id = grantId = leaseId` ساخته و تمام Grant در رزرو نگه داشته می‌شود.
- uncertain: فقط `reporting_state = uncertain`؛ هیچ تغییری در مبلغ رزرو انجام نمی‌شود.
- settlement نهایی: Upload/Download و مصرف واقعی یک‌بار ثبت می‌شود؛ تمام `reservation_held_bytes` باقی‌مانده آزاد می‌شود؛ `remaining_bytes = 0` و `reporting_state = finalized`.
- اگر Lease پیش از settlement منقضی یا revoked شده باشد، status عملیاتی حفظ می‌شود؛ settlement فقط وضعیت گزارش و حسابداری را تکمیل می‌کند.
- settlement جزئی یعنی Grant نهایی با مصرف کمتر از `granted_bytes`؛ بخش استفاده‌نشده آزاد می‌شود. این گزارش میانی نیست.

### 5.3 ممنوعیت مالکیت دوگانه

- `data_plane_stream` فقط از endpoint گزارش Data Plane.
- `quota_do_final` فقط از Inbox داخلی Outbox.
- هیچ Lease در هر دو مسیر پذیرفته نمی‌شود.
- `reporting_mode IS NULL` یا ناشناخته یعنی fail-closed؛ نه انتخاب خودکار یکی از مسیرها.

## 6. جداول مستقل موردنیاز

### 6.1 `quota_event_inbox`

حداقل: `ledger_id`، `event_id`، `event_type`، `schema_version`، `subscription_id`، `idempotency_key`، `payload_hash`، `payload_json`، `status`، `received_at`، `processed_at` و `rejection_code`.

قیود:
- `UNIQUE(ledger_id, event_id)`
- `UNIQUE(idempotency_key)`
- payload و هویت اصلی پس از درج immutable.
- همان key/hash اعمال‌شده ⇒ duplicate.
- همان key با hash متفاوت ⇒ conflict؛ overwrite ممنوع.

### 6.2 `quota_event_conflicts`

رکورد append-only برای hash/payload متعارض، هویت رویداد اصلی، علت و زمان. ثبت conflict باید مستقل از batch اصلی باشد تا rollback اثر حسابداری، شواهد تعارض را پاک نکند.

### 6.3 `quota_grant_settlements`

یک رکورد نهایی برای هر Grant:
- `grant_id` به‌عنوان PK و FK به `quota_leases(id)`.
- Subscription/Assignment/Worker/Session/source/epoch.
- `report_id` یکتا.
- `bytes_up`، `bytes_down`، `reported_bytes`.
- `observed_at`، `settled_at`، `received_at`.
- canonical `payload_hash` و idempotency key.
- قید `reported_bytes = bytes_up + bytes_down` و حداکثر یک settlement برای هر Grant.

این جدول جایگزین `usage_batches` نیست؛ فقط مسیر `quota_do_final` را ثبت می‌کند.

### 6.4 `quota_reservation_releases`

دفتر append-only آزادسازی **بخش استفاده‌نشده** رزرو:
- Lease و Subscription.
- `released_bytes > 0`.
- علت: settlement نهایی، Watermark نهایی، expiry/revoke قطعی یا transition مجاز دیگر.
- `source_event_key` یکتا.
- حداکثر یک release نهایی برای هر Lease، مگر اینکه طراحی آینده release جزئی را صریحاً تصویب کند.

مصرف Stream که رزرو را به مصرف تبدیل می‌کند release محسوب نمی‌شود؛ در Usage Batch ثبت می‌شود. این دفتر فقط مقدار رزروی را ثبت می‌کند که دیگر مصرف نشده و به ظرفیت آزاد بازمی‌گردد.

## 7. هویت پایدار Ledger و Outbox

- `event_id` در Outbox فقط در محدوده یک DO یکتا است.
- `ledger_id` باید در طول عمر همان DO ثابت بماند و در state پایدار DO نگهداری شود؛ استفاده از `event_id` به‌تنهایی یا تولید Ledger ID جدید هنگام retry ممنوع است.
- پیشنهاد فنی برای تعیین هویت: مقدار پایدار شناسه همان Durable Object که در زمان ساخت Ledger در جدول `quota_ledger` ذخیره و در هر event استفاده می‌شود. این پیشنهاد باید در تست eviction/restart تأیید شود.
- کلید Inbox: `quota-ledger:<ledgerId>:event:<eventId>`.
- `subscriptionId`، `assignmentId`، `workerId`، `sessionId` و Grant identity در payload رویداد باید با Lease تطبیق داده شوند.
- `issuedAt`، `expiresAt` و `settledAt` باید هنگام transition در DO پایدار شوند؛ Dispatcher هنگام retry timestamp جدید تولید نمی‌کند.

## 8. تغییرات اجباری در منطق موجود

### 8.1 Triggerهای Usage در Migration 0001

Trigger فعلی هنگام رسیدن `used_bytes + billable_bytes` به سقف، `reserved_bytes` را بدون تطبیق همه Leaseها صفر می‌کند و Leaseهای فعال دیگر را revoke می‌کند. نسخه جدید نباید رزروهای نامعلوم را خاموش پاک کند.

قاعده پیشنهادی:
- ابتدا رزرو همان Lease به اندازه Batch معتبر کاهش یابد.
- اگر مصرف به سقف Subscription می‌رسد، باید ثابت شود هیچ رزرو held دیگری باقی نمانده است؛ در غیر این صورت batch باید با خطای invariant rollback شود و reconciliation لازم شود.
- فقط releaseهای صریح و ثبت‌شده می‌توانند مبلغ held را صفر کنند؛ `reserved_bytes = 0` مستقیم بدون تسویه مجموع Leaseها ممنوع است.

### 8.2 Guardهای Migration 0004 و Suspend service

Guard فعلی تعلیق Subscription، `reserved_bytes = 0` را الزام می‌کند. سرویس `suspendSubscription` نیز مجموع `remaining_bytes` Leaseهای active را از رزرو کم و سپس آن Leaseها را revoked/zero می‌کند.

این منطق باید بازطراحی شود:
- تعلیق دسترسی و آزادسازی رزرو دو عملیات جدا هستند.
- Leaseهای unresolved/uncertain باید held باقی بمانند، حتی اگر Assignment و credential بسته شده باشند.
- Guard جدید باید `reserved_bytes` را با مجموع `reservation_held_bytes` قابل‌اثبات تطبیق دهد؛ صرفاً صفر بودن را شرط نکند.
- اگر Lease legacy با رزرو غیرقابل‌اثبات وجود دارد، عملیات باید fail-closed شود تا reconciliation دستی انجام شود.
- Reactivation باید تمام heldهای تاریخی را در سقف quota لحاظ کند و تا وجود هر ناسازگاری حسابداری ممنوع بماند.

### 8.3 Endpoint فعلی Data Plane

در `ingestDataPlaneUsageReport` فعلی، payload اعتبارسنجی و سپس با FKها و Triggerها درج می‌شود؛ اما پیش از درج، Lease از نظر `reporting_mode`، source instance و measurement epoch مورد انتظار بررسی نمی‌شود.

در نسخه بعد:
- فقط Lease با `reporting_mode = data_plane_stream` مجاز باشد.
- Subscription/Assignment/Worker/Lease دقیقاً تطبیق داده شوند.
- source instance و measurement epoch با identity ثبت‌شده Lease تطبیق داده شوند.
- status، expires_at، reporting_cutoff_at و reporting_state کنترل شوند.
- Lease با `quota_do_final` یا legacy/NULL رد شود.
- قیدهای DB نیز این مالکیت را enforce کنند؛ کنترل صرفاً در TypeScript کافی نیست.

### 8.4 Outbox فعلی DO

Outbox فعلی با eventTypeهای دامنه‌ای، snapshot عمومی نسخه 1 می‌نویسد. نسخه جدید باید payload نوع‌دار و event-specific با schema version جدید داشته باشد. Snapshotهای نسخه 0 و 1 فقط audit/history باقی بمانند؛ تبدیل حدسی آن‌ها به issued/settled و ACK خودکار ممنوع است.

## 9. رفتار انقضا، Failover و گزارش دیررس

- `expires_at` فقط استفاده جدید را می‌بندد؛ reservation held را آزاد نمی‌کند.
- grace فقط مهلت تحویل گزارش مشاهده‌شده پیش از انقضاست؛ تمدید دسترسی نیست.
- cutoff هنگام صدور ذخیره می‌شود؛ مقدار grace هنوز نیازمند تصمیم محصول است.
- پس از cutoff، گزارش به quarantine می‌رود؛ آزادسازی خودکار بر اساس گذشت زمان یا `remaining_bytes = 0` مجاز نیست.
- Failover ظرفیت Worker را می‌تواند طبق منطق ظرفیت آزاد کند، اما quota reservation تا تعیین تکلیف مصرف احتمالی نگه داشته می‌شود.
- گزارش دیررس فقط به Lease/Assignment/Worker تاریخی خودش متصل می‌شود و هرگز به Assignment جدید منتقل نمی‌شود.
- اگر مصرف تاریخی معتبر از سقف Subscription عبور کند، فعلاً quarantine؛ ایجاد بدهی/overage خارج از این طرح است.

## 10. تناقض مهم در Exhaustion و چند Lease

Trigger فعلی با رسیدن مصرف به سقف، تمام رزرو Subscription را صفر می‌کند. در مدل جدید این رفتار تنها زمانی مجاز است که مجموع heldهای تمام Leaseها به‌صورت اتمیک تعیین تکلیف شده باشد.

اگر هنگام ثبت یک Batch، Lease دیگری هنوز held و unresolved باشد:
- Batch نباید با پاک کردن رزرو آن Leaseها پذیرفته شود.
- عملیات باید rollback و invariant violation گزارش شود.
- پس از settlement/release معتبر Leaseهای دیگر، مصرف و وضعیت Subscription دوباره ارزیابی شود.

این قاعده از آزادسازی رزرو نامعلوم و دوباره‌خرج شدن quota جلوگیری می‌کند.

## 11. تست‌های پذیرش برای طرح یکپارچه

1. ایجاد Lease جدید برای هر دو reporting_mode با identity کامل.
2. legacy Lease بدون reporting_mode یا reservation state: عدم dispatch و عدم تغییر رزرو خودکار.
3. صدور DO Grant و افزایش رزرو دقیقاً یک بار؛ retry یکسان duplicate.
4. صدور Grant با hash متفاوت: conflict بدون اثر حسابداری.
5. settlement نهایی DO با مصرف کمتر از Grant: افزایش used به مقدار واقعی و آزادسازی کل held.
6. settlement کامل: used درست و held صفر.
7. uncertain: held بدون تغییر.
8. expiry و revoke: status تغییر کند ولی held تا finalization معتبر باقی بماند.
9. Stream batch: کاهش هم‌زمان held Lease و reserved Subscription به اندازه مصرف.
10. Watermark ناقص/متعارض: عدم release.
11. late report در grace: فقط با هویت کامل و سقف مجاز.
12. late report بعد از cutoff یا overage: quarantine بدون اثر حسابداری.
13. دو مسیر گزارش‌دهی برای یک Lease: مسیر غیرمالک رد شود.
14. رسیدن Subscription به سقف با Lease held دیگر: rollback، نه صفر کردن خاموش reserved.
15. suspend با Lease نامطمئن: دسترسی بسته شود اما رزرو حفظ شود؛ reactivation تا تطبیق حسابداری مجاز نباشد.
16. commit D1 و شکست ACK در DO: replay duplicate و سپس ACK.
17. دو Dispatcher هم‌زمان: یک اثر حسابداری.
18. evict/restart DO: ledger_id و event identity ثابت بمانند.
19. failure در هر statement: Inbox، Lease، settlement، release و Subscription بدون اثر جزئی.
20. تمام migrationها روی دیتابیس محلی تازه و fixtureهای legacy اجرا شوند؛ Migrationهای قبلی ویرایش نشوند.

## 12. تصمیمات باز که عمداً عددگذاری/حدس نشده‌اند

1. طول `late_report_grace_seconds`.
2. مدت نگهداری و escalation حالت uncertain.
3. سیاست overage/debt؛ تا تصویب، quarantine.
4. قرارداد دقیق Watermark تولیدکننده Data Plane.
5. سیاست دستی Finance برای reconciliation و ثبت adjustment.
6. آیا `quota_reservation_releases` در آینده به چند release جزئی نیاز دارد یا هر Lease فقط یک release نهایی خواهد داشت.

## 13. مرز اجرا و گیت بعدی

- این سند فقط بازبینی و یکپارچه‌سازی طراحی است.
- هیچ Migration SQL، Trigger، Runtime code یا تستی تغییر نکرده است.
- هیچ منبع Cloudflare، D1، Durable Object، KV، R2، Binding، Secret، Route یا دامنه‌ای ایجاد/تغییر/حذف نشده است.
- هیچ Deploy یا remote Wrangler اجرا نشده است.
- Gate بعدی: بازبینی DDL دقیق Migration جدید و Triggerهای جایگزین، با تست محلی SQLite/D1 روی دیتابیس تازه و fixtureهای legacy.
- Dispatcher تا عبور از تمام تست‌های حسابداری و idempotency ساخته نمی‌شود.
- WireGuard و UDP خارج از این مرحله باقی می‌مانند.
