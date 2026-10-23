# FirmaWeb para Claude Code

Plugin oficial de [FirmaWeb](https://www.firmaweb.app), firma electrónica simple (Ley 19.799) de
Certifika SpA, para [Claude Code](https://claude.com/claude-code). Le pides a Claude en palabras
simples lo que necesitas y él lo hace con la clave de API de tu cuenta FirmaWeb:

- **Mandar a firmar** uno o varios PDF a una o más personas, en el orden que indiques.
- **Saber si ya firmaron** y **descargar los PDF firmados**.
- **Ver cuántas firmas te quedan.**
- **Firma masiva**: liquidaciones, contratos o anexos a cientos de personas en un solo lote, con el
  gerente o representante legal firmando todos al final.
- **Firma desatendida**: el firmante registrado de tu empresa firma todo lo que tiene pendiente de
  una vez, con el código de su aplicación de autenticación.

Ejemplos de lo que puedes pedir:

> Manda a firmar contrato.pdf a Juan Pérez (12.345.678-5, juan@correo.cl) y después a María González.
>
> ¿Ya firmaron el contrato de arriendo?
>
> Descárgame el firmado en Descargas.
>
> Manda las liquidaciones de septiembre de esta carpeta a todos los trabajadores de la planilla.

## Siempre te pregunta antes de actuar

Enviar a firma manda correos a terceros y descuenta firmas, y eso no se deshace. Por eso Claude
**primero te muestra un resumen** (documentos, firmantes en orden, costo y saldo) y solo envía
cuando le respondes que sí. Para firmar por el firmante registrado, además necesita el código de 6
dígitos que esa persona le da en ese momento.

Tu clave de API **nunca pasa por el chat**: la guardas tú en tu terminal (ver más abajo) y queda en
un archivo que solo tu usuario puede leer.

## Requisitos

- [Claude Code](https://claude.com/claude-code) instalado.
- [Node.js](https://nodejs.org) 20 o más reciente (`node --version` para revisarlo).
- Una cuenta de FirmaWeb con firmas disponibles en <https://escritorio.firmaweb.app>.

## Instalación

Dentro de Claude Code, escribe:

```
/plugin marketplace add OWNER/REPO
/plugin install firmaweb@firmaweb
```

Luego reinicia Claude Code (o escribe `/reload-plugins`) para que tome el plugin.

<!-- PENDIENTE: reemplazar OWNER/REPO por el repositorio público definitivo en GitHub. -->

## Generar tu clave de API

1. Entra a la consola: <https://escritorio.firmaweb.app>.
2. Ve a **Administrar → Clave de API → Generar credenciales**. Necesitas el permiso
   *Acceso a todos los documentos* (si no lo ves, pídeselo al administrador de tu cuenta).
3. Aparecen el **APIUSER** y la **APIKEY**. La clave se muestra una sola vez: tenla a mano para el
   paso siguiente.

Si tu empresa ya tiene un sistema conectado a FirmaWeb con una clave de API, **no generes una
nueva**: la anterior deja de funcionar al instante y tu sistema quedaría sin acceso. Usa la misma
clave o consulta a quien administra esa integración.

## Guardar la clave (una sola vez)

Pídele a Claude "configura FirmaWeb": te dará un comando que empieza con `node` y termina en
`firmaweb.mjs configurar`. Cópialo y córrelo **en tu terminal**, fuera del chat. Te pedirá el
APIUSER y la APIKEY (la clave no se ve mientras la escribes), comprobará que funcionan y te dirá
cuántas firmas tienes.

Las credenciales quedan en `~/.config/firmaweb/credenciales` con permisos solo para tu usuario.
Si alguna vez pegas la clave en un chat por error, genera una nueva en la consola y vuelve a
configurarla.

## Costo

El plugin es gratis. Cada envío descuenta firmas del saldo de tu cuenta FirmaWeb: **una firma por
cada firmante y por cada documento** (2 firmantes × 3 PDF = 6 firmas). En la firma masiva, cada
documento cuesta una firma por la persona más una por cada firmante común (200 liquidaciones con
el gerente como firmante común = 400 firmas). Claude te muestra el costo y tu saldo antes de enviar.

Si un proceso vence sin que nadie haya firmado, las firmas vuelven a tu saldo.

Planes y compra de firmas: <https://www.firmaweb.app/comprarfirma>.

## Qué datos maneja

- Los PDF y los datos de los firmantes (nombre, RUT y correo) viajan directamente de tu equipo a
  FirmaWeb (`https://escritorio.firmaweb.app`), igual que si usaras la consola.
- En tu equipo quedan las credenciales, un token temporal y una lista de tus envíos
  (`~/.config/firmaweb/`) para poder consultar su estado después. Claude no lee el archivo de
  credenciales.
- Como con cualquier archivo que abres en Claude Code, lo que Claude lee para armar el envío (por
  ejemplo, una planilla con los trabajadores) pasa por Claude.

## Soporte

Escríbenos a **ayuda@mail.firmaweb.app**. Nunca incluyas tu clave de API ni códigos en el correo.

Documentación de la API de FirmaWeb: <https://escritorio.firmaweb.app/ayuda/api>.

---

Certifika SpA · FirmaWeb · <https://www.firmaweb.app>

## Licencia

El código de este plugin es MIT (ver `LICENSE`), © 2026 Certifika SpA. La licencia no incluye la marca
FirmaWeb ni el servicio: para usarlo necesitas una cuenta FirmaWeb con firmas disponibles.
