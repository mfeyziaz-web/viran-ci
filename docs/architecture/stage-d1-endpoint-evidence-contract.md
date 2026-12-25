# قرارداد طراحی شواهد Deployment و سلامت Endpoint

**وضعیت:** پیشنهاد معماری؛ فقط مستندات  
**پایه:** PR43 ممیزی Endpoint provenance/health  
**دامنه:** تعریف منبع معتبر برای Deployment و قرارداد Probe؛ بدون پیاده‌سازی یا عملیات Cloudflare

## 1. تصمیم اصلی پیشنهادی

برای Workerهای VIRAN، اعتماد به Endpoint باید از ترکیب دو شاهد مستقل حاصل شود:

1. **Control-plane evidence از Cloudflare:** API رسمی Deployments برای همان Account و Script، شناسهٔ Deployment فعال و تمام Versionهای متصل به آن همراه با درصد ترافیک را برمی‌گرداند.
2. **Data-plane evidence از Probe واقعی:** درخواست فعال به Endpoint موردنظر، TLS و WebSocket Upgrade را بررسی می‌کند و پاسخ قابل‌اعتبارسنجی باید هویت Worker و Version/Revision اجراشده را نشان دهد.

هیچ‌کدام به‌تنهایی کافی نیست:
- API مدیریت Cloudflare نشان می‌دهد کدام Versionها به Deployment متصل‌اند؛ اما ثابت نمی‌کند مسیر VLESS/WS روی شبکه و Host/Path موردنظر سالم است.
- Probe موفق به‌تنهایی منشأ Deployment یا تعلق آن به Account/Script مورد انتظار را ثابت نمی‌کند.

## 2. منبع authoritative برای Deployment

Cloudflare API مرجع Control Plane باشد:

- فهرست Deploymentها: `GET /accounts/{account_id}/workers/scripts/{script_name}/deployments`
- دریافت یک Deployment مشخص: `GET /accounts/{account_id}/workers/scripts/{script_name}/deployments/{deployment_id}`
- فهرست Versionها برای تطبیق جزئیات: `GET /accounts/{account_id}/workers/scripts/{script_name}/versions`

طبق مستندات Cloudflare، اولین Deployment در فهرست، آخرین Deployment فعال برای سرویس‌دهی است. Deployment شامل Version IDها و درصد ترافیک هر Version است. در انتشار تدریجی ممکن است بیش از یک Version ترافیک دریافت کند؛ بنابراین فقط ثبت یک Version ID یا انتخاب «آخرین Version آپلودشده» نادرست است.

**قاعدهٔ پذیرش پیشنهادی MVP:** برای صدور Credential جدید، Deployment باید دقیقاً یک Version با سهم ۱۰۰٪ داشته باشد. اگر چند Version فعال، سهم کمتر از ۱۰۰٪، پاسخ ناقص یا وضعیت نامشخص مشاهده شد، Endpoint برای صدور جدید تأیید نشود. پشتیبانی از چند Version/Gradual Deployment نیازمند طراحی جداگانهٔ Version affinity و Probe هر نسخه است.

همچنین Cloudflare اعلام می‌کند انتشار Deployment ممکن است برای رسیدن به تمام نقاط شبکه زمان ببرد. پس یک پاسخ API موفق بلافاصله پس از Deploy به معنی یکسان‌شدن نسخه در همه نقاط نیست. Probeها باید پس از Deployment و در پنجرهٔ انتشار اجرا شوند و اختلاف Revision در مشاهدات باعث باقی‌ماندن وضعیت در حالت نامطمئن شود.

## 3. هویت مورد انتظار و تطبیق

قبل از فراخوانی API، سیستم باید هویت مورد انتظار را از رکورد داخلی محافظت‌شدهٔ VIRAN به‌دست آورد:

- شناسهٔ داخلی Worker در VIRAN
- Account ID ثبت‌شده برای همان Worker
- Cloudflare Script Name ثبت‌شده و مالکیت آن در VIRAN
- شناسهٔ Artifact/Build مورد انتظار و Hash محتوای Build در صورت دسترس بودن
- تنظیمات دقیق Endpoint: scheme، hostname، port، path، TLS/SNI و Host
- شناسهٔ Revision داخلی که پس از مشاهدهٔ Deployment و تطبیق کامل ساخته می‌شود

سپس پاسخ API باید با Account ID و Script Name مورد انتظار خوانده شود. نام Worker، hostname یا metadata ارسالی از Caller به‌تنهایی هویت قابل‌اعتماد نیست.

**نکته:** Cloudflare Deployment ID و Version ID دو شناسهٔ متفاوت‌اند. هر دو باید نگهداری شوند؛ Deployment ID نمایندهٔ پیکربندی انتشار و Version ID نمایندهٔ کد Worker است. در صورت وجود چند Version، همهٔ آن‌ها و درصدهایشان باید ثبت شوند، نه فقط اولین مورد.

## 4. قرارداد Probe مستقل

Probe باید از مسیر عمومی واقعی Endpoint عبور کند و حداقل این مراحل را انجام دهد:

1. TLS handshake معتبر برای hostname/SNI مورد انتظار.
2. درخواست WebSocket Upgrade به path دقیق مورد انتظار.
3. پاسخ Upgrade معتبر؛ صرف HTTP 200 یا پاسخ health عمومی کافی نیست.
4. یک Challenge تصادفی و کوتاه‌عمر که Probe ایجاد می‌کند، به Worker برسد و پاسخ آن قابل تطبیق باشد.
5. پاسخ Worker باید شامل هویت غیرمحرمانهٔ Worker، Revision/Version فعال و Challenge متناظر باشد.
6. Revision گزارش‌شده باید با Versionهای فعال Deployment از Control Plane تطبیق داشته باشد.
7. نتیجه همراه با زمان، Probe ID، مقصد، Deployment ID، Version ID، نتیجهٔ TLS و Upgrade ذخیره شود.

Challenge باید یک‌بارمصرف یا محدود به زمان باشد؛ نباید شامل UUID مشتری، Credential، توکن مدیریتی یا Secret باشد. پاسخ Probe نباید اطلاعات حساس حساب Cloudflare را افشا کند.

این Probe فقط مسیر VLESS/WebSocket و هویت نسخه را بررسی می‌کند؛ آزمون احراز هویت مشتری، پذیرش Session، عبور Payload یا مصرف Quota نیست و جای تست‌های انتها‌به‌انتها را نمی‌گیرد.

## 5. Freshness، انتشار و Fail-closed

قرارداد وضعیت:

- `resource_ready`: Resource وجود دارد و مالکیت داخلی تطبیق دارد.
- `deployment_observed`: Cloudflare Deployment و Versionهای فعال با هویت مورد انتظار تطبیق دارند.
- `endpoint_probe_passed`: Probe فعال TLS/WS و Challenge موفق بوده است.
- `endpoint_verified`: شواهد Control Plane و Data Plane برای یک Revision یکسان، تازه و سازگارند.
- `endpoint_unknown`: API/Probe در دسترس نیست، نتیجه مبهم است یا شواهد منقضی شده‌اند.
- `endpoint_unhealthy`: Probe صریحاً شکست خورده یا Revision ناسازگار است.

سیاست پیشنهادی:
- هر Deployment جدید، تغییر Version، تغییر Host/Path/SNI یا تغییر Artifact، Revision قبلی را فوراً برای صدور جدید نامعتبر کند.
- شکست یا timeout در API/Probe هرگز به موفقیت تعبیر نشود.
- Health evidence دارای `observed_at` و `expires_at` باشد؛ مدت دقیق TTL باید با تست انتشار و هزینهٔ Probe تعیین شود، نه حدس.
- قبل از صدور Credential، Evidence در همان Revision و در محدودهٔ TTL دوباره بررسی شود.
- در اختلاف Control Plane و Probe، وضعیت `endpoint_unknown` یا `endpoint_unhealthy` و صدور متوقف شود.
- Credentialهای قبلی خودکار به Revision جدید منتقل نشوند؛ چرخهٔ Rotation/Failover قرارداد جداگانه دارد.

## 6. حداقل مجوز و مرز امنیتی

خواندن Deployment و Version باید با API Token محدود به Account/منابع Worker مربوط به VIRAN و حداقل مجوز Read موردنیاز انجام شود. از Global API Key یا دسترسی Account-wide غیرضروری استفاده نشود. Token فقط در Secret Store مجاز نگهداری شود و هرگز در D1، Intent، log، Outbox یا پاسخ Probe نوشته نشود.

این سند مجوز ساخت Secret یا اتصال Token را صادر نمی‌کند. انتخاب permission دقیق باید در پیاده‌سازی با مستندات روز Cloudflare و محدودهٔ واقعی token تطبیق داده شود.

## 7. دادهٔ پیشنهادی برای Endpoint Evidence

مدل منطقی پیشنهادی (نه DDL):

- `worker_id`
- `cloudflare_account_id`
- `cloudflare_script_name`
- `deployment_id`
- `active_versions[]`: شامل `version_id` و `traffic_percentage`
- `artifact_digest` یا build identity در صورت قابل‌اثبات بودن
- `endpoint_fingerprint`: مشتق‌شده از Host/Path/SNI/Transport؛ بدون Secret
- `revision_id`: شناسهٔ داخلی immutable برای مجموعهٔ شواهد
- `probe_id`
- `probe_observed_at` و `probe_expires_at`
- `tls_result`، `websocket_upgrade_result` و `challenge_result`
- `reported_runtime_revision`
- `evidence_status`

هیچ UUID مشتری یا متن کامل VLESS Config در این رکورد قرار نگیرد.

## 8. تست‌های پذیرش قبل از پیاده‌سازی

1. Account ID یا Script Name اشتباه باعث رد Evidence شود.
2. Deployment ID معتبر اما متعلق به Script دیگر رد شود.
3. Version آپلودشده ولی Deployنشده به‌عنوان Version فعال پذیرفته نشود.
4. Deployment با دو Version فعال یا درصدهای ناقص برای MVP رد شود.
5. Rollback به Version قدیمی Revision جدید بسازد؛ «آخرین Version آپلودشده» ملاک نباشد.
6. Probe موفق به Host یا Path اشتباه رد شود.
7. TLS موفق ولی WebSocket Upgrade ناموفق رد شود.
8. Upgrade موفق با Challenge اشتباه یا منقضی رد شود.
9. Probe با Revision متفاوت از Deployment رد شود.
10. انتشار در حال همگرایی با مشاهدهٔ Versionهای متفاوت، Verified نشود.
11. API timeout، Probe timeout، Evidence منقضی و پاسخ ناقص همگی fail-closed باشند.
12. هیچ Secret، UUID یا Config در log/خطا/Probe response ظاهر نشود.
13. تغییر Endpoint پس از ایجاد Intent، Intent قدیمی را به Revision جدید منتقل نکند.

## 9. مرزهای خارج از این تصمیم

این سند هیچ‌یک از موارد زیر را پیاده‌سازی یا فعال نمی‌کند:
- آپلود Artifact یا ساخت/انتشار Worker Version
- ایجاد Deployment یا تغییر درصد ترافیک
- فعال‌سازی workers.dev، Route یا Domain
- ایجاد API Token/Secret یا تغییر مجوزهای حساب
- اجرای Probe روی Worker واقعی
- ایجاد جدول، Migration، D1 binding یا Durable Object جدید
- اتصال Job Runner به Intent Store یا صدور Credential
- اتصال Relay، مسیر عمومی VLESS یا Telegram Webhook

## 10. گیت ادامه

پس از تأیید این قرارداد، قدم بعدی فقط طراحی Interfaceهای TypeScript و تست‌های Contract با پاسخ‌های ساختگی Cloudflare API و Probe خواهد بود. پیاده‌سازی اجرایی فقط پس از بازبینی جداگانه انجام می‌شود و هر عملیات واقعی Cloudflare نیازمند مجوز صریح مستقل است.

**نتیجه:** Cloudflare Deployments API مرجع هویت انتشار و نسخه‌های فعال است؛ Probe واقعی TLS/WebSocket مرجع سلامت مسیر و تطبیق Runtime است. صدور Credential تنها زمانی مجاز می‌شود که هر دو شاهد تازه و متعلق به یک Revision واحد باشند.
