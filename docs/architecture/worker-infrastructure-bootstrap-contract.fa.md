# قرارداد ایمن چرخه عمر زیرساخت Worker در VIRAN

وضعیت: تصمیم معماری و قرارداد اجرایی؛ بدون فراخوانی API واقعی و بدون تغییر منبع Cloudflare.

## هدف و مرزبندی

این سند ترتیب و شروط چرخه عمر زیرساخت Cloudflare Worker را تثبیت می‌کند. ساخت Worker Resource، بارگذاری Version، انتشار Deployment و عمومی‌کردن Endpoint چهار عملیات مستقل‌اند. موفقیت هر مرحله مجوز اجرای مرحله بعدی نیست.

این چرخه متعلق به Infrastructure Provider است؛ با `DataPlaneProvider.provision()` که برای تخصیص و مدیریت اشتراک مشتری است ادغام نمی‌شود. خرید یا تمدید اشتراک نباید Worker زیرساختی جدید بسازد.

## منابع حقیقت

- D1 وضعیت تجاری و وضعیت مورد انتظار VIRAN را نگه می‌دارد.
- Cloudflare منبع مشاهده وضعیت Remote است؛ مشاهده Remote به‌تنهایی مجوز تغییر وضعیت D1 نیست.
- `worker_infrastructure_operations` و رویدادهای immutable آن، هویت عملیات، fingerprint، marker، وضعیت، تلاش‌ها و شناسه‌های Remote را نگه می‌دارند.
- `workers.infrastructure_state` خلاصه وضعیت چرخه عمر است؛ جایگزین تاریخچه عملیات نیست.
- هیچ Token یا مقدار Secret نباید وارد رویداد، fingerprint قابل مشاهده، log یا پیام خطای کاربر شود.

## ماشین حالت سطح Worker

ترتیب مجاز:

`unmanaged → resource_pending → resource_ready → version_pending → version_ready → deployment_pending → deployed → endpoint_pending → endpoint_ready`

وضعیت‌های `failed` و `outcome_unknown` وضعیت‌های توقف‌اند، نه میان‌بُر برای ادامه چرخه.

قواعد:

1. در هر Worker حداکثر یک عملیات زیرساختی حل‌نشده مجاز است؛ قفل تا تعیین تکلیف `outcome_unknown` آزاد نمی‌شود.
2. هر عملیات پیش از Provider write باید در D1 با idempotency key، request fingerprint و operation marker پایدار ثبت شود.
3. شناسه‌های Remote پس از ثبت غیرقابل‌تغییرند؛ تعارض شناسه یا مالکیت به توقف و بررسی دستی منجر می‌شود.
4. عملیات Provider فقط یک بار ارسال می‌شود. timeout، قطع شبکه، پاسخ 5xx یا پاسخ موفق نامعتبر نتیجه مبهم است؛ POST/PUT کورکورانه تکرار نمی‌شود.
5. هر reconciliation فقط خواندنی است و باید هویت، مالکیت و fingerprint/marker همان عملیات را بررسی کند.
6. خطای قطعی Provider می‌تواند عملیات را failed کند؛ خطای مبهم باید outcome_unknown بماند تا مشاهده معتبر یا تصمیم عملیاتی مستقل حاصل شود.

## مرحله ۱: ساخت Worker Resource

- نام Worker و شناسه Account از رکوردهای ثبت‌شده VIRAN می‌آیند؛ Account ID از ورودی آزاد کاربر گرفته نمی‌شود.
- پیش از POST، Worker هم‌نام خوانده می‌شود.
- فقط نشانگر مالکیت مورد انتظار VIRAN پذیرفته می‌شود؛ Worker ناشناس یا متعلق به عملیات دیگر conflict است و هرگز adopt، overwrite یا delete نمی‌شود.
- Worker جدید با workers.dev و Preview خاموش و بدون فعال‌سازی endpoint ساخته می‌شود.
- پس از POST، GET مستقل باید شناسه immutable و نشانگر مالکیت را تأیید کند.
- در نتیجه مبهم، فقط GET reconciliation مجاز است؛ اگر Worker پیدا نشد یا مالکیت قابل اثبات نبود، عملیات خودکار تکرار نمی‌شود.
- اگر فرایند Control Plane پس از ثبت عملیات در حالت `running` متوقف شود، عملیات نباید برای همیشه در این حالت رها بماند. پس از گذشت حداقل پنج دقیقه از `started_at`، یک بازیاب می‌تواند با compare-and-set آن را به `reconciling` ببرد و فقط GET اجرا کند.
- بازیابی عملیات `running` نیز هرگز POST را تکرار نمی‌کند. اگر Worker پیدا شد، نام و ownership marker تطبیق داده و شناسه Remote ثبت می‌شود؛ اگر پیدا نشد یا API قابل‌دسترسی نبود، Worker و عملیات به `outcome_unknown` می‌روند و قفل تا بررسی بعدی حفظ می‌شود.
- پاسخ بازیاب فقط با lease timestamp همان تلاش اجازه تغییر D1 دارد؛ پاسخ دیررس یک تلاش قدیمی نمی‌تواند نتیجه تلاش جدیدتر را بازنویسی کند.

## مرحله ۲: بارگذاری Version بدون انتشار

- Version فقط روی Worker Resource تأییدشده بارگذاری می‌شود.
- درخواست Create Version باید صریحاً `deploy=false` داشته باشد؛ Upload نباید ترافیک را جابه‌جا کند.
- پیش از ارسال، fingerprint محتوای ماژول‌ها و operation marker پایدار ثبت می‌شوند.
- reconciliation باید تمام صفحات فهرست Versionها را بخواند و هم‌زمان Worker، marker و content fingerprint را تطبیق دهد.
- تطبیق ناقص، تکراری یا متناقض به outcome_unknown / reconciliation_required منجر می‌شود؛ انتخاب «جدیدترین Version» به‌تنهایی مجاز نیست.
- Version ID فقط پس از تطبیق کامل در D1 ثبت و وضعیت به version_ready تغییر می‌کند.
- اگر Control Plane پس از ثبت عملیات در حالت `running` متوقف شود، بازیابی پس از پنج دقیقه (قابل تنظیم در بازه ۱ دقیقه تا ۲۴ ساعت) با CAS به `reconciling` انجام می‌شود؛ بازیاب فقط فهرست Versionها و هویت Worker را با GET می‌خواند و هرگز Create Version را تکرار نمی‌کند.
- وضعیت `version_pending` فقط با lease همان عملیات به `outcome_unknown` منتقل می‌شود. اگر نتیجه Remote با marker و fingerprint قابل اثبات نباشد، قفل حفظ می‌شود و عملیات خودکار از نو اجرا نمی‌شود.

### قرارداد API و مرز اثبات اولین Version

بررسی مشخصات OpenAPI رسمی Cloudflare این توالی API را تأیید می‌کند:

1. ساخت Worker Resource با `POST /accounts/{account_id}/workers/workers` انجام می‌شود. در مدل پاسخ، فیلد `deployed_on` در صورت نداشتن Deployment مقدار `null` دارد.
2. ساخت Version با `POST /accounts/{account_id}/workers/workers/{worker_id}/versions` انجام می‌شود. بدنه JSON شامل `main_module`، `modules` و annotationهاست.
3. پارامتر Query به نام `deploy` در endpoint ساخت Version تعریف شده است؛ فقط وقتی `true` باشد Cloudflare Deploymentای می‌سازد که ۱۰۰٪ ترافیک را به Version جدید می‌فرستد. VIRAN باید صریحاً `deploy=false` بفرستد.
4. Deployment مستقل از طریق `POST /accounts/{account_id}/workers/workers/{worker_id}/deployments` ساخته می‌شود.

این مشخصات جدایی Resource، Version و Deployment را تأیید می‌کند و مبنای کد فعلی VIRAN است. با این حال، متن قرارداد API صریحاً تضمین نمی‌کند که اولین Version بلافاصله پس از ساخت Resource تازه و بدون Version قبلی در همه حساب‌ها پذیرفته شود. بنابراین این جزئیات هنوز Remote-verified نیست.

تست محلی باید سناریوی Resource تازه با `deployed_on: null` و فهرست Version خالی را پوشش دهد، درخواست `deploy=false` را بررسی کند و ثابت کند هیچ درخواست Deployment یا fallback به Script Upload قدیمی ارسال نمی‌شود. این تست، صحت قرارداد و رفتار کد را در برابر پاسخ‌های شبیه‌سازی‌شده بررسی می‌کند؛ جایگزین آزمون واقعی Cloudflare نیست.

اگر Create Version در این وضعیت پاسخ خطای قطعی یا مبهم بدهد، Provisioning باید متوقف و نتیجه طبق قواعد خطا/ابهام ثبت شود. استفاده از Script Upload قدیمی به‌عنوان fallback ممنوع است، چون ممکن است Upload و Deployment را با هم انجام دهد. هر آزمون Remote برای رفع این ابهام نیازمند اجازه صریح و مستقل کاربر است.

## مرحله ۳: Deployment مستقل

- Deployment فقط برای Version ثبت‌شده در `latest_uploaded_version_id` و پس از تأیید صریح انتشار مجاز است.
- operation باید target_version_id و marker ثابت داشته باشد.
- قبل از write، وضعیت فعلی Deployment خوانده می‌شود تا جابه‌جایی ناخواسته یا انتشار هم‌زمان تشخیص داده شود.
- نتیجه موفق فقط وقتی پذیرفته می‌شود که Cloudflare Deployment ID و Version ID هدف را برگرداند و خواندن مستقل همان وضعیت را تأیید کند.
- در نتیجه مبهم، فقط reconciliation خواندنی مجاز است؛ اگر چند Deployment با marker/Version متناقض دیده شود، عملیات متوقف می‌شود.
- D1 فقط پس از تطبیق کامل، active_version_id، active_deployment_id و infrastructure_state=deployed را ثبت می‌کند.
- اگر فرایند پس از ثبت عملیات در `running` متوقف شود، پس از پنج دقیقه بازیابی با CAS و lease انجام می‌شود. بازیاب فقط تاریخچه Deployment را با GET می‌خواند؛ هیچ POST انتشار مجددی انجام نمی‌دهد.
- وضعیت `deployment_pending` فقط تحت lease همان عملیات به `outcome_unknown` می‌رود. اگر marker، Version هدف و Deployment یکتا تطبیق نکنند، عملیات fail-closed باقی می‌ماند.
- rollback نیز عملیات مستقل، ثبت‌شده و قابل ممیزی است؛ rollback خودکار در پاسخ به خطای مبهم مجاز نیست.

## مرحله ۴: فعال‌سازی Endpoint عمومی

- Endpoint عمومی تا پایان Upload، Deployment و Health Check معتبر خاموش می‌ماند.
- فعال‌سازی workers.dev یک عملیات مستقل با ثبت قبلی، پاسخ Provider و reconciliation جداگانه است.
- فعال‌سازی Account-level workers.dev subdomain هرگز خودکار انجام نمی‌شود؛ این تغییر Account-wide است و نیازمند تأیید صریح جداگانه کاربر است.
- وجود URL یا subdomain در پاسخ API، اثبات فعال‌بودن Endpoint یا سلامت Data Plane نیست.
- Health Check باید از مسیر واقعی و با پاسخ مورد انتظار انجام شود؛ صرف HTTP 200 از یک مسیر عمومی، اثبات کارکرد VLESS، مصرف Quota یا سازگاری کلاینت‌ها نیست.
- تنها پس از Health Check موفق و مجوز فعال‌سازی، وضعیت endpoint_ready ثبت می‌شود.

## قفل‌های امنیتی و عملیاتی

- هیچ عملیات این سند به‌طور پیش‌فرض به Telegram handler یا مسیر خرید اشتراک متصل نمی‌شود.
- Token حساب فقط در Control Plane رمزگشایی می‌شود و به Worker، Data Plane، Outbox یا log منتقل نمی‌شود.
- نام Worker، Account ID، نشانگر مالکیت و operation marker باید از رکوردهای پایدار و اعتبارسنجی‌شده استخراج شوند.
- وجود Worker/Version/Deployment بدون تطبیق مالکیت و هویت عملیات، موفقیت محسوب نمی‌شود.
- برای Secretهای write-only، وجود metadata اثبات‌کننده برابری مقدار نیست؛ قواعد fail-closed سند Provisioning Journal همچنان لازم‌الاجراست.
- هیچ Cron، Route، workers.dev، Preview یا binding تولیدی در این مرحله فعال نمی‌شود.
- تمام تست‌ها باید با Fetch mock و D1 محلی/شبیه‌سازی‌شده انجام شوند؛ هیچ API واقعی Cloudflare در CI فراخوانی نمی‌شود.

## ترتیب پیاده‌سازی بعدی

1. تطبیق کد موجود Version و Deployment با قرارداد OpenAPI و افزودن تست برای هر اختلاف.
2. بررسی کامل صفحه‌بندی و تشخیص ambiguity در Version/Deployment reconciliation.
3. تکمیل تست‌های state transitionها و ثبت شناسه‌های Remote.
4. بررسی مسیر اولین Version با پاسخ‌های Remote فقط در صورت مجوز صریح و مستقل کاربر؛ تا آن زمان این مورد یک محدودیت تأییدنشده باقی می‌ماند.
5. ساخت orchestration داخلی فقط پس از تکمیل مراحل بالا؛ بدون اتصال به مسیر مشتری.
6. هر آزمون Remote، ساخت واقعی Worker، انتشار، فعال‌سازی endpoint یا تغییر Account-level subdomain نیازمند تأیید صریح و مستقل کاربر است.

## نتیجه

این سند طراحی و ترتیب عملیات را مشخص می‌کند؛ پیاده‌سازی یا اجرای چرخه Provisioning را اعلام نمی‌کند. تا وقتی اولین Version، مالکیت، Deployment و Health Check به‌صورت مستقل اثبات نشده‌اند، Worker آماده سرویس‌دهی تلقی نمی‌شود.
