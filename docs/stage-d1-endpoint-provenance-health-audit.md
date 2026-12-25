# ممیزی Provenance و سلامت Endpoint برای صدور VLESS

**وضعیت:** ممیزی معماری و تعریف گیت‌های پذیرش؛ فقط مستندات  
**مبنای بررسی:** PR42 با SHA `03a88dadc978449078ff01da0954360fcbc8e3cf` و کد فعلی در همان زنجیره  
**هدف:** مشخص‌کردن شواهد لازم برای اعتماد به Endpoint پیش از اتصال Commerce Job Runner به Credential Intent Store  
**مرز ایمنی:** این PR هیچ Runtime، Migration، Secret، Binding، Route، Relay، Provider، Worker، Assignment، Subscription، Telegram، منبع Cloudflare یا Deployment واقعی را تغییر نمی‌دهد.

## 1. نتیجهٔ ممیزی

**Endpoint فعلی برای صدور Credential قابل اعتماد و تأییدشده نیست.** کد فعلی می‌تواند Metadata را از نظر شکل و سازگاری URL اعتبارسنجی کند، اما اثبات نمی‌کند که این Metadata را Provisioner مورد اعتماد تولید کرده، همان نسخه واقعاً Deploy شده، مسیر WebSocket در آن وجود دارد یا سرویس اکنون سالم است.

در نتیجه:
- `endpointRevision` فعلی فقط یک رشتهٔ ساختاریافته است؛ شناسهٔ اثبات‌شدهٔ نسخهٔ Deployشده نیست.
- `workers.status = active` و `infrastructure_state = resource_ready` به‌تنهایی آمادگی مسیر VLESS را ثابت نمی‌کنند.
- پاسخ `GET /health` در `src/index.ts` سلامت سرویس مدیریتی VIRAN را اعلام می‌کند؛ نه وجود یا سلامت مسیر VLESS/WebSocket روی Worker مقصد.
- اتصال Job Runner به Intent Store و صدور Credential تا رفع این گیت ممنوع بماند.

## 2. شواهد مستقیم از کد

### 2.1 Metadata Parser

`src/services/vless-endpoint-metadata.ts`:
- نسخهٔ Schema، پروتکل VLESS، انتقال WS، URL امن HTTPS، Host، Path و قالب `endpointRevision` را بررسی می‌کند.
- تطابق hostname بین `publicBaseUrl` و `expectedServiceUrl` را کنترل می‌کند.
- در توضیح خود صریحاً می‌گوید فقط Metadata را اعتبارسنجی می‌کند و وجود Route زنده را اثبات نمی‌کند.
- از Caller می‌خواهد نویسندهٔ رکورد و فعال‌بودن Revision جاری برای Worker را جداگانه اثبات کند.

**نتیجه:** اعتبارسنجی ساختاری لازم است، اما provenance، deployment identity و health نیست.

### 2.2 Builder و Issuer

`src/services/vless-credential-issuance.ts`:
- Metadata ذخیره‌شده را Parse می‌کند و Config را به URL/Path متصل می‌کند.
- در توضیح خود انتظار دارد Caller، Metadata را از Provisioner مورد اعتماد گرفته و Revision سالم جاری را تأیید کرده باشد.
- خودش هیچ بررسی شبکه‌ای یا اثبات منشأ انجام نمی‌دهد.

`src/services/active-credential-issuance.ts`:
- Assignment، Worker، Account، Subscription و سازگاری Config با `service_url` و Metadata ذخیره‌شده را بررسی می‌کند.
- این بررسی‌ها نشان نمی‌دهند که همان Endpoint در Cloudflare Deploy شده یا مسیر WebSocket آن پاسخ می‌دهد.

### 2.3 Cloudflare Resource Provisioning

`src/services/cloudflare-worker-resource-provisioning.ts` و `src/services/cloudflare-worker-infrastructure-api.ts`:
- عملیات فعلی صرفاً ساخت/بازیابی رکورد Resource مربوط به Worker را انجام می‌دهد.
- کد صریحاً Upload کد، ساخت Version، Deploy، فعال‌سازی `workers.dev` یا نصب Route را انجام نمی‌دهد.
- Tag مالکیت VIRAN یک نشانگر عملیاتی برای جلوگیری از Adopt/Overwrite اشتباه است؛ مرز اعتماد رمزنگاری‌شده یا اثبات Endpoint نیست.
- وضعیت `resource_ready` نتیجهٔ آماده‌شدن Resource است، نه نتیجهٔ Deploy و Health مسیر VLESS.

### 2.4 Worker Entry Point

`src/index.ts`:
- مسیرهای قابل مشاهده شامل Telegram Webhook، چالش داخلی Data Plane، و `/health` هستند.
- مسیر عمومی VLESS/WebSocket در Router فعلی متصل نشده است.
- `/health` فقط نام سرویس و نسخهٔ VIRAN را برمی‌گرداند؛ از آن نمی‌توان سلامت Endpoint اختصاصی VLESS را نتیجه گرفت.

### 2.5 Intent

PR40، در جدول `commerce_credential_issuance_intents`، مقدار `endpoint_revision` را Immutable می‌کند و آن را به Job، Subscription، Assignment و Worker متصل می‌سازد. این کار از تغییر هویت Intent جلوگیری می‌کند، اما اعتبار اولیهٔ Revision را اثبات نمی‌کند. Immutable کردن دادهٔ نامعتبر، آن را معتبر نمی‌کند.

## 3. مدل شواهد لازم

پیش از صدور Credential، باید برای هر Worker یک Endpoint Evidence قابل راستی‌آزمایی وجود داشته باشد که حداقل این موارد را به هم متصل کند:

1. **هویت منبع:** شناسهٔ داخلی Worker، شناسهٔ Account مربوط به VIRAN، شناسهٔ واقعی Cloudflare Worker و نام Resource؛ بدون اتکا به نام یا URL به‌تنهایی.
2. **هویت Artifact/Deployment:** شناسهٔ نسخهٔ Deployشده یا Hash محتوای Artifact، زمان Deploy و نتیجهٔ تأییدشدهٔ Provider. صرف وجود Resource یا Tag کافی نیست.
3. **Endpoint Binding:** پروتکل، Transport، hostname، path، TLS/SNI و Host header دقیقاً به همان Deployment و Worker متصل باشند.
4. **Revision غیرقابل جعل در لایهٔ برنامه:** Revision باید از شواهد Deployment/Provisioner مشتق یا به آن متصل شود؛ رشته‌ای که اپراتور یا Caller آزادانه در JSON می‌نویسد کافی نیست.
5. **Health Evidence:** آزمون فعال روی Endpoint واقعی که TLS و WebSocket Upgrade را بررسی کند و پاسخ را به هویت همان Worker/Revision متصل سازد. پاسخ عمومی `/health` یا موفقیت API مدیریت Cloudflare کافی نیست.
6. **زمان و تازگی:** زمان مشاهده، مهلت اعتبار، شناسهٔ Probe و Revision هدف ثبت شوند. Health منقضی یا نامشخص باید به معنی عدم آمادگی باشد.
7. **ابطال و تغییر:** هر Deploy، تغییر Route/Path/Host، تغییر Artifact یا تغییر Worker باید Revision قبلی را نامعتبر کند تا Credential جدید با Endpoint قدیمی صادر نشود.

Evidence باید از منبعی تولید شود که هویت آن قابل اعتماد است؛ مثلاً پاسخ API احراز هویت‌شدهٔ Provider برای Deployment، همراه با Probe فعال مستقل. نحوهٔ امضا/احراز اصالت و مرجع کلید باید در طراحی اجرایی جداگانه تعیین شود؛ این سند الگوریتم یا Secret خاصی را تحمیل نمی‌کند.

## 4. قرارداد پیشنهادی وضعیت‌ها

وضعیت‌های زیر باید از وضعیت کلی Resource جدا باشند:

- `resource_ready`: فقط Resource در Cloudflare وجود دارد و مالکیت آن تطبیق دارد.
- `deployment_ready`: Artifact مشخص با شناسه/Hash معلوم روی همان Worker Deploy شده است.
- `endpoint_verified`: Endpoint از نظر اتصال به Deployment و تنظیمات VLESS/WS/TLS تأیید شده است.
- `endpoint_healthy`: Probe تازه و موفق برای همان Revision ثبت شده است.
- `endpoint_unhealthy` یا `endpoint_unknown`: Probe شکست خورده، منقضی شده یا نتیجه مبهم است؛ صدور Credential جدید باید fail-closed باشد.

فقط ترکیب معتبر و تازهٔ `deployment_ready`، `endpoint_verified` و `endpoint_healthy` می‌تواند گیت صدور Credential را باز کند. `resource_ready` به‌تنهایی هرگز کافی نیست.

## 5. تست‌های پذیرش الزامی

پیش از پیاده‌سازی باید تست‌های خودکار برای این موارد طراحی شوند:

- Metadata با JSON معتبر ولی منبع ناشناس رد شود.
- Revision متعلق به Worker دیگر یا Account دیگر رد شود.
- Revision با Deployment ID/Artifact Hash متفاوت رد شود.
- تغییر Artifact یا Route باعث نامعتبرشدن Health قبلی شود.
- Probe برای Host، Path، SNI یا Worker اشتباه پذیرفته نشود.
- TLS موفق ولی WebSocket Upgrade ناموفق، سالم محسوب نشود.
- پاسخ `/health` مدیریتی به‌اشتباه به‌عنوان Health مسیر VLESS پذیرفته نشود.
- Health قدیمی، ناموجود، نامشخص یا دارای Revision ناسازگار، صدور را مسدود کند.
- تغییر Endpoint پس از ایجاد Intent، Intent قدیمی را به Revision جدید منتقل نکند.
- رقابت/Retry نتواند با Evidence منقضی Credential صادر کند.
- لاگ‌ها و خطاها هیچ UUID، Config، Secret یا اطلاعات حساس مشتری را افشا نکنند.

## 6. گیت‌های باز و ترتیب ادامه

این ممیزی نشان می‌دهد که هنوز شواهد واقعی Deploy و Endpoint در کد موجود نیست. بنابراین قدم بعدی نباید اتصال Runner یا افزودن مسیر عمومی باشد.

ترتیب امن ادامه:
1. تصمیم‌گیری دربارهٔ منبع authoritative برای Deployment identity و Endpoint Evidence.
2. طراحی Provider/Provisioner contract برای ایجاد و Deploy Artifact و ثبت Revision، بدون اجرای زنده در این مرحله.
3. طراحی Probe فعال و قرارداد freshness/expiry و ابطال Revision.
4. افزودن تست‌های محلی و CI برای جعل Metadata، تغییر Revision، Probe ناموفق و Health منقضی.
5. فقط پس از اثبات این موارد، طراحی گیت صدور Credential و اتصال Runner به Intent Store.

## 7. تصمیم اجرایی

**اتصال Commerce Job Runner به Intent Store، صدور Credential، و فعال‌سازی Route/Relay در این مرحله انجام نشود.**

این PR صرفاً سند ممیزی و معیار پذیرش است. هیچ Migration، Secret، Binding، Route، Provider، Worker، Assignment، Subscription، Telegram، Cloudflare Resource یا Deployment واقعی ایجاد یا تغییر نمی‌کند.
