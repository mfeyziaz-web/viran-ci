# طرح یکپارچه‌سازی صدور Credential با Provisioning سفارش

**وضعیت:** طرح معماری مبتنی بر ممیزی کد و Migrationها؛ بدون تغییر Runtime یا Schema.  
**مبنای بررسی:** PR34 با SHA `3cdec2237986f2b6845a249ec8b0e6eb9b0f6859`.  
**مرز ایمنی:** این سند مجوز ساخت Secret، Migration، Route، Provisioning واقعی، تغییر Cloudflare یا Deploy نیست.

## 1. نتیجهٔ کلیدی ممیزی

در مخزن، سرویس پایدار صدور Credential از قبل وجود دارد:

- `src/services/active-credential-issuance.ts` تابع `issueVlessCredential` را ارائه می‌کند.
- این سرویس Subscription، Assignment، Worker و Account را در D1 دوباره بررسی می‌کند؛ کانفیگ را با `service_url` و `vless_endpoint_metadata_json` تطبیق می‌دهد؛ UUID را نرمال می‌کند؛ پاکت نسخهٔ ۱ را با AES-256-GCM رمز می‌کند؛ Lookup HMAC و Fingerprint مستقل را می‌سازد.
- Credential، Lookup Hash و در صورت Failover وضعیت Rotation قبلی در یک `D1.batch` درج/به‌روزرسانی می‌شوند.
- کلید Idempotency، Fingerprint نسخه‌دار، Unique Indexها و Triggerهای Migrationهای 0011 و 0012 از اتصال اشتباه و صدور تکراری جلوگیری می‌کنند.
- `test/active-credential-issuance.test.ts` تست یکپارچهٔ Worker/SQLite دارد و پس از صدور، Credential را با Resolver واقعی بازیابی می‌کند.

بنابراین PR34 نباید به‌عنوان یک صادرکنندهٔ دوم یا مسیر ذخیره‌سازی موازی توسعه یابد. مسئولیت رمزگذاری، Lookup Hash، Fingerprint، Idempotency و نوشتن D1 باید در همان `issueVlessCredential` باقی بماند.

## 2. مرز PR34 با سرویس موجود

`prepareVlessCredential` در PR34 هم‌اکنون این موارد را انجام می‌دهد:

- UUID جدید تولید می‌کند؛
- کانفیگ VLESS/WS/TLS را از Endpoint Metadata می‌سازد؛
- پاکت رمزگذاری‌شده، Ciphertext و Lookup Hash را محاسبه می‌کند؛
- اما هیچ داده‌ای را در D1 ذخیره نمی‌کند.

در مقابل، `issueVlessCredential` همین Ciphertext و Lookup Hash را خودش تولید می‌کند و آن‌ها را به‌صورت اتمیک ذخیره می‌کند. اتصال مستقیم فعلی این دو تابع باعث محاسبهٔ دوبارهٔ رمزگذاری و HMAC و ایجاد دو محل ظاهراً مسئول برای یک قرارداد می‌شود.

**تصمیم طراحی پیشنهادی برای مرحلهٔ بعد:**

1. PR34 فقط مسئول ساخت UUID و متن کانفیگ Endpoint-bound باشد؛ خروجی آن شامل UUID، متن کانفیگ و Endpoint Revision باشد، نه Ciphertext یا Lookup Hash.
2. `issueVlessCredential` تنها مالک رمزگذاری، HMAC، Fingerprint، Idempotency و D1 persistence بماند.
3. Orchestrator مورداعتماد، خروجی Builder را با همان Assignment/Worker و کلید Idempotency قطعی Job به `issueVlessCredential` بدهد.
4. متن کانفیگ فقط در حافظهٔ مسیر داخلی باقی بماند؛ در خروجی عمومی، Log، Outbox یا Job ذخیره نشود.
5. پاسخ Issuer فقط شناسه‌ها و نسخه را به Orchestrator برگرداند؛ بازیابی متن مشتری فقط از Resolver مالکیت‌محور انجام شود.

## 3. آنچه Schema واقعاً تضمین می‌کند

### Credential و Lookup Hash

- جدول `subscription_credentials` در Migration 0001 ساخته شده است.
- Migration 0010 جدول `subscription_credential_lookup_hashes` را می‌سازد؛ کلید اصلی آن `(credential_id, key_version)` و قید یکتایی آن `(key_version, lookup_hash)` است.
- Migration 0011 ستون‌های `assignment_id` و `worker_id` را اضافه می‌کند و Trigger درج Credential را به Assignment فعال و Worker/Account فعال مقید می‌کند.
- Migration 0012 ستون‌های `issuance_idempotency_key`، `issuance_request_fingerprint`، `issuance_fingerprint_key_version` و `rotated_from_credential_id` را اضافه می‌کند؛ کلید Idempotency و نسخهٔ Credential یکتا هستند.
- Triggerهای Lookup درج Hash را به Credential فعال و متصل به Assignment معتبر محدود می‌کنند؛ تغییر هویت Hash و حذف آن نیز ممنوع است.
- Migration 0013 ستون nullable به نام `workers.vless_endpoint_metadata_json` اضافه می‌کند. مقدار JSON معتبر به‌تنهایی منشأ مورداعتماد یا زنده‌بودن Route را ثابت نمی‌کند.

در نتیجه، برای اتصال Builder به Issuer در حالت عادی Migration جدیدی لازم به نظر نمی‌رسد؛ هر تغییر Schema فقط پس از اثبات نیاز از روی تست و قیود موجود پیشنهاد می‌شود.

### Job و Assignment

- Migration 0053 جدول `commerce_provisioning_jobs` را با شناسه‌های پایدار سفارش، Order Item، Subscription و Outbox، کلید Idempotency و Lease/Lock Token می‌سازد.
- `claimNextCommerceProvisioningJob` فقط Job را Claim می‌کند و اطلاعات سفارش/اشتراک را می‌خواند؛ هیچ Provisioning یا صدور Credential انجام نمی‌دهد.
- `completeCommerceProvisioningJob` تنها وقتی Job را کامل می‌کند که Subscription فعال و دارای زمان شروع/انقضای معتبر، Assignment فعال و Credential فعال متصل به همان Assignment باشد.
- `retryCommerceProvisioningJob` فقط Lease فعلی را آزاد یا Job را Dead-letter می‌کند؛ این تابع نیز Orchestrator نیست.

## 4. شکاف Provider و Endpoint Metadata

کد `cloudflare-worker-resource-provisioning.ts` با Provider API برای ایجاد Resource مربوط به Worker ارتباط می‌گیرد و نتیجهٔ Resource را در D1 ثبت می‌کند. توضیح و مرز کد صریحاً می‌گوید این مسیر:

- کد Worker را Upload نمی‌کند؛
- Version نمی‌سازد یا Deploy نمی‌کند؛
- Route مربوط به VLESS را نصب یا اثبات نمی‌کند؛
- Endpoint Metadata تولیدشده از نصب و Health Verification را ثبت نمی‌کند.

همچنین `parseVlessWebSocketEndpointMetadata` فقط ساختار و تطبیق URL را اعتبارسنجی می‌کند. این تابع نمی‌تواند اثبات کند JSON را Provider مورداعتماد تولید کرده یا Route واقعاً فعال است.

پس پیش از صدور برای مشتری، یک مسیر Provisioner مورداعتماد لازم است که حداقل این شواهد را فراهم کند:

1. نتیجهٔ Provisioning با Operation ID و Idempotency Key مشخص؛
2. Worker ID دقیق و نتیجهٔ قابل Reconcile؛
3. Endpoint Metadata نسخه‌دار که از نتیجهٔ واقعی نصب/پیکربندی Route به‌دست آمده باشد؛
4. Health/Service verification برای همان Endpoint Revision؛
5. ثبت Metadata فقط پس از بررسی مالکیت Worker و تطبیق Revision؛
6. رفتار روشن برای نتیجهٔ مبهم Provider؛ عدم ساخت Assignment یا Credential جدید با شناسهٔ تازه تا Reconciliation نتیجهٔ قبلی.

تا زمان وجود این مسیر، هیچ JSON دستی یا ورودی آزاد نباید به‌عنوان اثبات Endpoint مورداعتماد پذیرفته شود.

## 5. توالی Orchestration پیشنهادی

این توالی هنوز پیاده‌سازی نشده است:

1. Job با Lease معتبر Claim شود؛ تمام درخواست‌های بعدی به همان Job ID، Lock Token و Idempotency Key وابسته باشند.
2. Snapshot کامل Resource Demand از Order Item خوانده شود؛ از پروفایل فعال روز یا استنتاج بر اساس حجم/مدت استفاده نشود.
3. Worker و Account از منابع اختصاصی VIRAN انتخاب شوند و ظرفیت معتبر/رزرو اتمیک بررسی شود؛ ظرفیت نامعلوم یا `operational_limit = NULL` مانع تخصیص است.
4. Provisioner مورداعتماد Worker/Route را با شناسهٔ عملیات پایدار Provision و نتیجهٔ مبهم را Reconcile کند.
5. Endpoint Metadata معتبر و Health نتیجهٔ همان Revision ثبت/تأیید شود.
6. Assignment دقیق برای Subscription فعال شود؛ پیش از این نقطه Credential ساخته یا قابل‌استفاده نشود.
7. Builder فقط UUID و کانفیگ را از Metadata مورداعتماد و نام نمایشی مشتری بسازد.
8. Issuer موجود با Idempotency Key پایدار Job، Credential و Lookup Hash را در D1 به‌صورت اتمیک ثبت کند.
9. Resolver واقعی همان Credential را با Subscription/Assignment/Worker تطبیق دهد؛ تست یکپارچه باید همین مسیر را ثابت کند.
10. Subscription فقط پس از موفقیت تخصیص، Provisioning و Health Verification فعال شود؛ زمان اشتراک از لحظهٔ فعال‌سازی موفق آغاز شود.
11. Job فقط با شرط‌های فعلی `completeCommerceProvisioningJob` تکمیل شود.
12. Telegram Delivery پس از ثبت موفق و کنترل مالکیت، از مسیر امن بازیابی Resolver انجام شود؛ متن کانفیگ در Outbox عمومی قرار نگیرد.

هر مرحلهٔ مبهم باید با شناسه‌های قبلی خوانده و Reconcile شود. Retry نباید UUID/Assignment/Reservation جدیدی بسازد که اثر قبلی را پنهان کند. Lease منقضی‌شده نیز به‌تنهایی مدرک شکست Provisioner یا مجوز آزادسازی ظرفیت نیست.

## 6. مواردی که باید در PR پیاده‌سازی بعدی آزموده شوند

- Builder فقط UUID و کانفیگ Endpoint-bound بسازد و هیچ Ciphertext/Hash موازی تولید نکند.
- Issuer موجود با همان خروجی Builder، Credential را ثبت کند و Resolver همان کانفیگ را بازیابی کند.
- UUID، کانفیگ و Endpoint Revision با Worker/Assignment دیگری قابل استفاده نباشد.
- Retry همان Job/Idempotency Key، همان Credential را بازیابی کند و UUID یا Credential تکراری نسازد.
- Idempotency Key یکسان با Fingerprint متفاوت رد شود.
- رقابت دو Issuance برای یک Subscription باعث دو Credential فعال یا دو Lookup Hash متعارض نشود.
- شکست D1.batch هیچ Credential یا Lookup Hash ناقص/یتیمی باقی نگذارد و Rotation نیمه‌کاره رخ ندهد.
- تغییر یا فقدان Endpoint Metadata، غیرفعال‌شدن Assignment/Worker/Account و منقضی‌شدن Subscription موجب Fail-Closed شود.
- Provider timeout یا پاسخ مبهم به صدور دوباره با شناسهٔ جدید منجر نشود.
- Job با Credential متعلق به Assignment دیگر Completed نشود.
- هیچ UUID، کانفیگ، Secret یا Ciphertext وارد Log، Outbox یا پاسخ غیرمجاز نشود.

تست‌ها باید از Migration chain واقعی و Worker/SQLite integration استفاده کنند؛ Mock به‌تنهایی کافی نیست.

## 7. مرزهای عملیاتی

این طرح هیچ‌یک از موارد زیر را ایجاد یا تغییر نمی‌دهد: Secret، Binding واقعی، Migration، Worker، Durable Object Namespace، Route، WebSocket/TCP Relay، Webhook، Cron، Cloudflare Resource یا Deployment. همهٔ PRها Draft و باز باقی می‌مانند تا تأیید صریح جداگانه.
