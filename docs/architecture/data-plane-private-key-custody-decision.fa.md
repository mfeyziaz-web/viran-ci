# تصمیم پیشنهادی نگهداری کلید خصوصی Data Plane

**وضعیت:** تصمیم معماری پیشنهادی برای بازبینی؛ هنوز پیاده‌سازی یا Provisioning نیست.  
**وابستگی:** PR20 — طراحی Registry هویت و کلیدها.  
**دامنه:** انتخاب روش custody برای کلید خصوصی Ed25519 هر Source Instance.  
**محدودیت:** هیچ Secret، Binding، Worker، Account، D1، DO یا منبع واقعی Cloudflare تغییر نمی‌کند و هیچ Deploy انجام نمی‌شود.

## ۱. تصمیم پیشنهادی

برای نسخه اول VIRAN، از **Cloudflare Workers Secret اختصاصی هر Worker/Source Instance** به‌عنوان محل نگهداری کلید خصوصی استفاده شود.

- نام پیشنهادی binding: `VIRAN_DP_SIGNING_PRIVATE_KEY`.
- قالب ذخیره: PKCS#8 رمزگذاری‌نشده فقط در مقدار Secret؛ هرگز در Wrangler vars، فایل پیکربندی، D1، DO، KV، Outbox یا Log قرار نگیرد.
- کلید عمومی Ed25519 در Registry مرکزی D1 ثبت می‌شود.
- هر Source Instance کلید مستقل دارد؛ اشتراک کلید بین Workerها یا Accountها ممنوع است.
- کلید خصوصی فقط در همان Worker برای امضا استفاده می‌شود و به درخواست مشتری یا Control Plane runtime برگردانده نمی‌شود.

مبنای انتخاب: Workers Secrets binding بومی Cloudflare است، مقدار آن به‌صورت رمزگذاری‌شده به Worker متصل می‌شود و پس از ثبت، در داشبورد/Wrangler قابل مشاهده نیست. Secrets خارج‌شده از فایل نسخه جدید، در نسخه‌های بعدی حفظ می‌شوند مگر اینکه صریحاً جایگزین یا حذف شوند. این روش به محصول جانبی یا سرویس پولی جداگانه وابسته نیست.

## ۲. مدل Provisioning و مرز اعتماد

در مدل انتخابی، کلید توسط یک Provisioner محدود و کنترل‌شده تولید می‌شود و مقدار private key از حافظه همان فرایند به API مدیریت Worker ارسال می‌شود تا به‌عنوان Secret ثبت شود.

این یعنی private key در لحظه Provisioning از حافظه Provisioner عبور می‌کند. بنابراین عبارت «private key هرگز وارد Control Plane نمی‌شود» در این مدل صحیح نیست و نباید در اسناد یا ادعاهای امنیتی استفاده شود.

کنترل‌های الزامی:

1. Provisioning در مسیر/سرویس مجزا از APIهای عادی مشتری اجرا شود.
2. برای هر Cloudflare Account از Credential محدود به همان Account و حداقل مجوز لازم استفاده شود؛ Credential عمومی یا مشترک بین همه Accountها مجاز نیست.
3. private key فقط در حافظه فرایند Provisioner و برای مدت لازم وجود داشته باشد.
4. بدنه درخواست API، ورودی/خروجی ابزارها، خطاها، traceها، crash dump و logها نباید شامل private key یا PKCS#8 باشند.
5. private key در D1، DO، KV، R2، Outbox، GitHub، CI artifact یا فایل پایدار ذخیره نشود.
6. بعد از ثبت Secret، Provisioner فقط public key، key ID، نسخه، شناسه عملیات و نتیجه ثبت را نگه دارد.
7. مقدار Secret نباید برای تأیید موفقیت از API خوانده شود؛ تأیید از مسیر public-key challenge و امضای واقعی در Worker انجام شود.
8. Provisioning باید idempotent باشد و در شکست میانی Source را در حالت provisioning نگه دارد؛ فعال‌سازی پیش از اثبات موفقیت ممنوع است.

## ۳. جریان پیشنهادی

1. Control Plane یک Source Instance و Key ID را با وضعیت provisioning ایجاد می‌کند.
2. Provisioner برای همان Source یک جفت‌کلید Ed25519 تولید می‌کند.
3. public key و metadata غیرمحرمانه به فرایند ثبت کلید ارائه می‌شوند.
4. private key در همان فرایند به Secret مختص Worker مقصد ارسال می‌شود.
5. پس از تأیید موفقیت ثبت Secret، Worker با آن کلید یک challenge یک‌بارمصرف را امضا می‌کند.
6. Control Plane امضا را با public key ثبت‌شده Verify می‌کند.
7. فقط پس از تطبیق مستقل Account/Worker، موفقیت challenge و ثبت audit، Source و Key فعال می‌شوند.
8. private key از حافظه Provisioner تا حد ممکن آزاد/پاک می‌شود؛ هیچ نسخه پشتیبان از آن نگهداری نمی‌شود.

اگر هر مرحله شکست بخورد، Source فعال نمی‌شود. کلید ناقص یا نامطمئن باید با ابطال و Provisioning مجدد مدیریت شود؛ fallback به HMAC یا کلید مشترک مجاز نیست.

## ۴. ملاحظات Deployment و پایداری

- Secret به‌عنوان binding همان Worker مصرف می‌شود؛ به حافظه isolate وابسته نیست.
- Restart، eviction یا تعویض isolate نباید نیازمند تولید کلید تازه باشد.
- انتشار نسخه جدید کد نباید Secret را ناخواسته حذف یا با مقدار خالی جایگزین کند.
- تغییر Secret ممکن است نسخه جدید Worker ایجاد/فعال کند؛ رفتار دقیق API و اثر آن بر deployment باید در محیط آزمایشی مستقل بررسی شود.
- تا پیش از اثبات رفتار نسخه‌بندی و rollout، Provisioning/Rotation خودکار در Production فعال نمی‌شود.
- هیچ Worker واقعی حساب کاربر برای این آزمایش استفاده نمی‌شود.

## ۵. Rotation

1. کلید جدید با نسخه بالاتر تولید و در Secret مقصد Provision می‌شود.
2. challenge با کلید جدید Verify می‌شود.
3. Registry کلید جدید را فعال و کلید قبلی را verify_only می‌کند.
4. Leaseهای جدید فقط کلید جدید را pin می‌کنند.
5. Leaseهای قبلی فقط با کلید pin‌شده خودشان تا cutoff قابل Verify هستند.
6. پس از پایان Leaseهای وابسته، کلید قبلی از Verify خارج می‌شود؛ رکورد عمومی و Audit حذف نمی‌شوند.

Rotation نباید به‌صورت ضمنی با هر deployment عادی انجام شود.

## ۶. Revocation و رخداد امنیتی

- کلید در Registry فوراً revoked می‌شود.
- گزارش‌های جدید با آن کلید رد می‌شوند.
- Leaseهای وابسته uncertain/quarantined می‌شوند.
- رزرو تا reconciliation معتبر held می‌ماند.
- تعویض Secret به‌تنهایی جایگزین Revocation در Registry نیست.
- actor، زمان، دلیل و Source/Leaseهای متأثر Audit می‌شوند.

## ۷. چرا فعلاً Secrets Store انتخاب نمی‌شود؟

Cloudflare Secrets Store یک مخزن حسابی متمرکز و در وضعیت Open Beta است. در این نسخه، Secret اختصاصی Worker مرز جداسازی ساده‌تری برای هر Source می‌دهد و نیاز به وابستگی به قابلیت Beta را حذف می‌کند.

Secrets Store فقط در صورت نیاز واقعی به مدیریت متمرکز تعداد زیادی Secret و پس از بررسی دقیق دسترسی‌ها، هزینه/محدودیت‌ها و قابلیت‌های API دوباره ارزیابی می‌شود. هیچ تصمیمی برای ایجاد Store یا استفاده از آن در این PR گرفته نمی‌شود.

## ۸. تست‌های لازم پیش از پیاده‌سازی

### تست‌های محلی/شبیه‌سازی‌شده

- تولید و import/export Ed25519 PKCS#8 در Worker runtime.
- امضا با Secret binding mock و Verify با public key.
- رد درخواست در صورت نبودن Secret و fail-closed بودن Source.
- اثبات اینکه دو Source کلیدهای مستقل دارند.
- بررسی اینکه هیچ private key در D1، DO، Outbox، log و خطا ظاهر نمی‌شود.
- شبیه‌سازی restart و deployment با حفظ مقدار Secret.
- شکست Provisioning در هر مرحله و جلوگیری از فعال‌شدن Source.
- Rotation و Revocation با Leaseهای قدیمی.

### دروازه آزمایش Cloudflare

هر آزمایش API واقعی فقط پس از تأیید صریح کاربر و روی Account/Worker آزمایشی تازه و جداگانه انجام می‌شود. هیچ‌یک از منابع موجود حساب کاربر نباید استفاده یا تغییر داده شوند.

پیش از Production باید رفتار secret update، نسخه Worker، rollout، rollback، محدودیت API، حداقل مجوز token و حفظ Secret هنگام deployment به‌صورت عملی تأیید شود.

## ۹. محدودیت‌ها و ریسک پذیرفته‌نشده

- Provisioner در لحظه ایجاد Secret به private key plaintext دسترسی موقت دارد؛ این ریسک باید در threat model ثبت شود.
- Cloudflare Secret مانع دسترسی کد همان Worker به مقدار Secret نیست؛ هر کد مجاز در همان Worker می‌تواند از آن برای امضا استفاده کند.
- دسترسی مدیریتی گسترده به Worker می‌تواند امکان جایگزینی کد/Secret را ایجاد کند؛ اصل least privilege و audit ضروری است.
- این تصمیم به معنی تأیید Production، تکمیل Producer، صدور Stream Lease یا آزادسازی Final Watermark نیست.

## ۱۰. مرز این تغییر

- فقط این سند تصمیم معماری را اضافه می‌کند.
- هیچ کلید واقعی تولید یا ذخیره نمی‌شود.
- هیچ Secret، Binding، API Token، Worker، Account، D1، DO یا منبع Cloudflare تغییر نمی‌کند.
- هیچ Migration، Runtime، endpoint یا deployment انجام نمی‌شود.
- اجرای عملیاتی منوط به بازبینی این سند، تست‌های محلی و تأیید جداگانه کاربر برای هر آزمایش Cloudflare واقعی است.
