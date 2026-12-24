# ممیزی سازگاری Outbox سهمیه با D1

**شاخه:** develop  
**وضعیت:** ممیزی خواندن کد و Schema انجام شد؛ هیچ کد اجرایی، Migration، Binding یا منبع Cloudflare تغییر نکرده است.

## 1. نتیجه اجرایی

قرارداد مفهومی `quota-outbox-d1-settlement.fa.md` با جهت کلی Schema فعلی سازگار است، اما برای پیاده‌سازی مستقیم Dispatcher هنوز آماده نیست. دو شکاف حسابداری و یک شکاف Inbox باید پیش از نوشتن Dispatcher حل شوند:

1. در D1 مسیر اتمیک ثبت Grant صادرشده و افزایش رزرو Subscription وجود ندارد.
2. Trigger تسویه فعلی مصرف گزارش‌شده را ثبت می‌کند، اما باقی‌مانده Grant را در زمان تسویه نهایی آزاد نمی‌کند.
3. Outbox فعلی DO فقط snapshot کلی Ledger را منتشر می‌کند و D1 Inbox عمومی برای رویدادهای دامنه‌ای Grant وجود ندارد.

تا رفع این موارد، ساخت Dispatcher می‌تواند به رزرو یا مصرف نادرست منجر شود و نباید انجام شود.

## 2. وضعیت واقعی اجزای موجود

### Durable Object

در `src/providers/worker-native/quota-ledger-do.ts`:

- `quota_outbox` دارای `event_id` افزایشی محلی، `event_type`، `payload_json`، زمان ایجاد و زمان تحویل است.
- `writeState` برای هر transition یک snapshot نسخه 1 با revision و مقادیر limit/consumed/reserved/status درج می‌کند.
- payload فعلی فاقد Subscription/Assignment/Worker/Session/Grant/Lease identity و مقادیر Upload/Download است.
- `getPendingOutbox` رویدادهای تحویل‌نشده را بر اساس event_id مرتب می‌کند.
- `markOutboxDelivered` فقط رویداد موجود و تحویل‌نشده را علامت می‌زند؛ این API هنوز به نتیجه D1 متصل نیست.
- Grant و Report در SQLite محلی هویت و شمارنده‌های جهت‌دار دارند، اما Outbox هنوز آن‌ها را به‌صورت event-specific منتشر نمی‌کند.

### D1

در `migrations/0001_initial_schema.sql`:

- `quota_leases.id` کلید اصلی Lease است و ترکیب شناسه Lease، Subscription و Assignment برای FK استفاده می‌شود.
- `quota_leases` شناسه Worker، سقف Grant، مصرف گزارش‌شده، باقی‌مانده، وضعیت، idempotency key و زمان‌های صدور/انقضا را دارد.
- `usage_batches` شناسه Batch، Subscription/Assignment/Worker/Lease، sequence، bytes_up/down، billable_bytes، idempotency key و payload_hash را نگه می‌دارد.
- `UNIQUE(lease_id, sequence_number)` و کلیدهای یکتای Batch و idempotency از ثبت دوباره برخی اثرها جلوگیری می‌کنند.
- Migrationهای 0007 و 0008 هویت Stream و تغییرناپذیری آن را به Usage Batch اضافه کرده‌اند.
- `usage_batches` با وضعیت received درج و در همان D1 batch به validated منتقل می‌شود؛ Triggerها اثر مصرف را اعمال می‌کنند.
- جدول مستقلی برای Inbox رویدادهای Grant در Schema فعلی وجود ندارد. `usage_batches` فقط برای رویداد نهایی مصرف نقش رکورد idempotent را ایفا می‌کند.

## 3. شکاف اول: صدور Grant و ایجاد Lease

DO هنگام `issueGrant`، مقدار `grantedBytes` را به `reservedBytes` اضافه می‌کند. در مقابل، Schema فعلی D1 فقط جدول Lease را تعریف کرده و مسیر سرویس/Trigger متناظر برای ایجاد Lease و افزایش اتمیک `subscriptions.reserved_bytes` در نتیجه رویداد `quota.grant.issued` وجود ندارد.

قرارداد لازم برای event صدور باید حداقل شامل این هویت‌ها باشد:

- subscriptionId
- assignmentId و workerId
- sessionId
- grantId و leaseId؛ با تصمیم مصوب `leaseId = grantId`
- sequence
- grantedBytes
- sourceInstanceId و measurementEpoch
- issuedAt و expiresAt
- event identity و schemaVersion

اثر D1 باید در یک `DB.batch([...])` ثبت شود: ثبت Inbox/هویت رویداد، ایجاد Lease و افزایش `subscriptions.reserved_bytes`. پیش از اجرای آن باید وضعیت Subscription و Assignment و تطبیق هویت Worker بررسی شود. Retry همان رویداد نباید رزرو را دوباره افزایش دهد.

## 4. شکاف دوم: آزادسازی مانده در تسویه نهایی

Trigger فعلی `trg_usage_batch_validation_apply` در Migration 0001:

- `subscriptions.used_bytes` را به اندازه billable_bytes افزایش می‌دهد.
- اگر Lease فعال باشد، `subscriptions.reserved_bytes` را فقط به اندازه billable_bytes کاهش می‌دهد.
- `quota_leases.consumed_reported_bytes` را افزایش می‌دهد.
- `quota_leases.remaining_bytes` را فقط به اندازه مصرف گزارش‌شده کاهش می‌دهد.
- Lease را فقط وقتی exhausted می‌کند که remaining_bytes دقیقاً برابر مصرف همان Batch باشد.

این رفتار برای گزارش‌های تجمعی/مرحله‌ای مناسب است، اما با قرارداد مصوب «هر Grant دقیقاً یک گزارش نهایی تسویه دارد» کامل نیست. اگر Grant برابر 1000 بایت و مصرف نهایی 600 بایت باشد، DO تمام 1000 بایت رزرو را آزاد می‌کند؛ Trigger فعلی D1 فقط 600 بایت را از رزرو Subscription کم می‌کند و 400 بایت باقی‌مانده رزروشده می‌ماند. Lease نیز active و دارای remaining_bytes=400 باقی می‌ماند.

بنابراین رویداد `quota.grant.settled` باید اثر نهایی Lease را نیز در همان تراکنش اعمال کند: ثبت مصرف واقعی، بستن Lease و آزادسازی دقیقاً `grantedBytes - reportedBytes` از رزرو با کنترل وضعیت فعلی. این کار نباید با منطق گزارش‌های تکرارشونده Data Plane تداخل کند. پیش از تغییر Trigger باید قرارداد فعلی endpoint عمومی Usage و semantics آن حفظ و تفکیک شود.

## 5. رویداد دیررس پس از Failover

Schema فعلی Usage Batch، هویت تاریخی Assignment و Worker را از طریق FK به Lease و Assignment نگه می‌دارد. Trigger فعلی برای Lease غیرفعال، مصرف گزارش‌شده را ثبت می‌کند ولی reserved_bytes را کم نمی‌کند؛ این با حالتی که رزرو قبلاً آزاد شده سازگار است.

با این حال، پذیرش گزارش دیررس باید به تطبیق دقیق `leaseId/grantId`، Subscription، Assignment، Worker، sourceInstanceId و measurementEpoch وابسته باشد. هرگز رویداد Assignment قدیمی نباید به Assignment جدید نسبت داده شود. گزارش دیررس نباید رزرو جدید ایجاد کند.

## 6. Inbox و idempotency پیشنهادی

Endpoint فعلی `POST /internal/data-plane/usage` دارای HMAC و ورودی مخصوص گزارش خام Data Plane است. مصرف‌کننده DO→D1 نباید از این endpoint عبور کند یا HMAC آن را دور بزند.

پیشنهاد طراحی پیش از پیاده‌سازی:

- Inbox داخلی اختصاصی برای رویدادهای دامنه‌ای Grant تعریف شود؛ یا با دلیل روشن ثابت شود که توسعه رکوردهای فعلی برای هر دو نوع event کافی است.
- کلید idempotency سراسری و namespaced باشد؛ event_id به‌تنهایی فقط در محدوده همان DO یکتا است.
- Hash از canonical payload نسخه‌دار محاسبه و ذخیره شود.
- همان key/hash پاسخ duplicate بدهد.
- همان key با Hash متفاوت، یا Grant/Lease/identity ناسازگار، conflict و quarantine شود؛ overwrite ممنوع.
- اثر Inbox، Lease و تغییر شمارنده‌های Subscription در یک D1 batch اتمیک باشند.
- رویداد settled فقط پس از ثبت موفق issued همان Grant پردازش شود.
- ACK در DO فقط بعد از پاسخ قطعی accepted یا duplicate انجام شود؛ timeout، خطا یا conflict نباید ACK شود.

کلیدهای رویداد صدور و تسویه باید فضای نام مستقل داشته باشند و به هویت پایدار Grant/Subscription متصل باشند. برای Usage Batch نهایی، نگاشت `batchId = reportId` و `sequence_number = grant.sequence` با قرارداد قبلی حفظ شود.

## 7. ابهام‌هایی که باید قبل از DDL حل شوند

1. آیا D1 برای هر Grant فقط یک Usage Batch نهایی خواهد داشت؟ قرارداد فعلی می‌گوید بله؛ endpoint Data Plane فعلی از نظر مدل امکان دریافت چند Batch برای Lease را دارد. این دو مسیر باید از نظر مالکیت Lease و نوع منبع صریحاً جدا شوند.
2. زمان انقضای Lease و زمان تسویه نهایی چگونه تعیین می‌شود؟ Lease نباید قبل از تعیین تکلیف گزارش نامعلوم، خودکار آزاد شود.
3. وضعیت‌های uncertain و revoked در DO باید با کدام وضعیت Lease در D1 نگاشت شوند و چه زمانی رزرو واقعاً آزاد می‌شود؟
4. اگر Subscription در فاصله صدور Grant و دریافت event به وضعیت exhausted/expired/suspended برسد، سیاست پذیرش و رزرو باید صریح باشد.
5. محدودیت یکتای `usage_batches(lease_id, sequence_number)` باید با قرارداد یک Batch نهایی برای هر Grant آزمون شود؛ Sequence متعلق به Session است، اما Lease با Grant یکی است.

## 8. ترتیب امن مراحل بعدی

1. تثبیت جداسازی دو مسیر: گزارش‌های خام Data Plane و eventهای داخلی DO.
2. تصمیم نهایی درباره Inbox، canonical hash و دامنه idempotency.
3. طراحی state transition نهایی Lease برای issued، settled، uncertain، revoked و late report.
4. طراحی DDL/Trigger جدید به‌صورت additive؛ بدون تغییر Migrationهای اعمال‌شده.
5. ساخت تست‌های D1 روی دیتابیس محلی تازه برای رزرو، تسویه کامل/جزئی، replay، conflict، failover و late report.
6. فقط پس از سبزشدن همه تست‌ها، پیاده‌سازی Dispatcher و ACK.

## 9. محدودیت‌های حفظ‌شده

- هیچ Migration یا کد اجرایی در این ممیزی تغییر نکرده است.
- هیچ Worker، D1، Durable Object، KV، R2، Secret، Binding، Route یا منبع Cloudflare ایجاد/تغییر/حذف نشده است.
- هیچ Deploy یا remote Wrangler اجرا نشده است.
- Deploy Guard باید فعال بماند.
- WireGuard خارج از این مرحله است.
