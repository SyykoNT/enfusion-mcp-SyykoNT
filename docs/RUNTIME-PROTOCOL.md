# Runtime handler protocol

The wire protocol of two Workbench handlers that work on a running Play session: `EMCP_WB_RuntimeInspect` reads
the primitive fields of a named entity's components, and `EMCP_WB_RuntimeCall` calls one component method. The
server exposes them through `runtime_inspect` and `runtime_call`. The TypeScript types, limits and validators are in
`src/workbench/runtime-protocol.ts`.

## Token file

Both handlers refuse every request unless a matching token file exists. The handlers only read it; whoever uses the
handlers writes it and deletes it.

- Legacy path: `$profile:EnfusionMCP/runtime/<token>.token`, where `<token>` is 32 lowercase hex characters and `$profile:`
  is the Workbench profile folder.
- Lane path: `$profile:EnfusionMCP/runtime/<token>.<exeKey>.<runKey>.token`. Take the last executable path component after either slash, drop a final `.exe` regardless of ASCII case, fold ASCII uppercase letters to lowercase, and require 1 to 64 characters from `a-z`, `0-9`, `_`, `-`. The run key is the 32 lowercase hex characters `wb_launch` generates for `-emcpRun` on each lane start. The handler reads both keys from its own process; the server uses the owned launch record. Only the stock executable name without the run parameter selects the legacy path. Invalid keys refuse, without trying another file.
- UTF-8 text without a BOM, with LF or CRLF line ends. Line 1 is the token. Each further non-empty line is `allow <ComponentClass> <method>`.
- At most 64 lines are read, line 1 included.
- Lines are compared exactly; only the line end is removed. A line 1 with a space or tab before or after the token is
  `token not accepted`.
- An allow line counts only when it is exactly `allow`, the class and the method of the request, with one space between
  them, matching case, and nothing before or after. Any other line is ignored.

## `EMCP_WB_RuntimeInspect`

Request: `{token, entityName}`.

Reply: `{status, message, inPlayMode, entityName, entityClass, components: [{class, fields: [{name, type, value}], skipped}]}`.

- `status` is `ok` or `refused`.
- `fields` holds the `int`, `float`, `bool`, `string` and `vector` fields, with the value as text (`true` or `false`
  for a bool, `x y z` for a vector). Other fields are counted in `skipped` and never read.
- A string over 1,024 bytes is cut to at most 1,024 bytes, between two UTF-8 characters, and ends with `...`.
- A field whose value holds the token has the value `[withheld]` and `withheld: true`; other fields have no `withheld`.
- The raw `components` and `fields` arrays carry an empty `""` entry before each row; callers use
  `normalizeRuntimeInspectReply`.

## `EMCP_WB_RuntimeCall`

Request: `{token, receipt, entityName, componentClass, method, args: [{type, value}], returnType}`.

Reply: `{status, message, inPlayMode, called, returnType, returnValue, withheld, truncated, returnLength, receipt}`.

- `returnType` is `void`, `int`, `float`, `bool`, `string` or `vector`, and must fit the method. `returnValue` is empty
  for `void`.
- `returnValue` is capped at 1,024 bytes of UTF-8: a longer one is cut to at most 1,024 bytes, between two characters,
  as in an inspect reply, and ends with `...`. `truncated` is true exactly when it was cut. `returnLength` is the
  length in UTF-8 bytes of the full return value text. A refusal, a call that did not run and a `void` return have
  `truncated` false and `returnLength` 0.
- A return value that holds the token is not sent: `returnValue` is empty, `withheld` is true, `called` stays true,
  `status` stays `ok` and `message` says that the return value was withheld. The whole value is checked before any
  cut; a withheld one has `truncated` false and `returnLength` 0.
- `inPlayMode`, `called`, `withheld` and `truncated` can arrive as 0 or 1; callers use `normalizeRuntimeCallReply`.
- The log gets `EMCP_RT begin <receipt> <ComponentClass>.<method>` before the call and `EMCP_RT end <receipt> <status>`
  after it, also when the method cannot be compiled. A request refused before that point logs nothing.
- The component is the first one on the entity that is of the class or a subclass of it.

## Values

| Value | Rule |
|---|---|
| arg type | `int`, `float`, `bool`, `string` or `vector`; at most 9 args |
| `int` | `^-?[0-9]{1,10}$`, within int32 |
| `float` | `^-?[0-9]{1,9}(\.[0-9]{1,9})?$` |
| `bool` | `true` or `false` |
| `vector` | three floats of that form separated by one space |
| `string` | any text up to 1,024 bytes of UTF-8 |
| `componentClass`, `method` | `^[A-Za-z_][A-Za-z0-9_]{0,63}$` |
| `receipt` | `^[A-Za-z0-9-]{1,64}$` |
| `entityName` | 1 to 256 bytes of UTF-8, no control characters (U+0000 to U+001F, U+007F to U+009F) |

## Check order

Each step refuses with its own message, and nothing further is done:

1. The form of the request (token format, receipt, identifiers, entity name, arg count, each arg, return type). Before
   anything after the token format: a `receipt`, `entityName`, `componentClass`, `method` or the value of an arg of type
   `string` that equals or contains the token is refused with `request repeats the token`, and that reply gives
   back nothing from the request (empty `receipt`, `returnType` and `entityName`).
2. The token file exists and its line 1 is the token (`token not accepted` for both).
3. Call only: an allow line for exactly this class and method (`not allowlisted`).
4. Workbench is in Play (`not in Play: start Play and retry`; Play takes some seconds to start). `inPlayMode` is only
   meaningful once this check ran: a refusal at steps 1 to 3 reports 0, whether or not Play is running.
5. The entity is found by name.
6. Call only: the class exists, is a component class and a component of it is on the entity.
7. Call only: the method compiles with these argument types (`unknown method or wrong argument types`). The compiler
   may convert between some types, for example an int argument for a float parameter.

## The token in replies and logs

No reply field and no line the handlers print holds the current token, whatever its source: the request, game data
(field values, field and class names, return values) or engine text (compiler messages). A request that repeats it is
refused (check 1). A field value or return value that holds it is withheld as described above, and any other reply
string that holds it is `[withheld]`. The handlers never send or print the token file's text.

Text that the called method itself prints or stores is outside this: the handlers cannot control it, and the allow
lines, chosen by the user, are the limit.

## EMCP_WB_DiagMenu

The request carries `token`, `receipt`, `action`, `enumType`, `name` and `value` as strings. Both kinds accept `get` and `set`; only plain entries accept `toggle`. For `set`, plain entries take int32 text and ranges take decimal text with up to nine digits on either side of the point (no exponent). The tool requires canonical plain values (no leading zeros or `-0`); the handler accepts any int32 text. No raw ids. The tool checks the lane, arguments, listed kind and value format before the allowlist, process ownership and token file. The optional `range` boolean checks the kind and is never sent. The one send is bound to the local Workbench PID and start time. It starts no watcher, even on timeout.

| Enum type | Getter | Setter |
|---|---|---|
| `SCR_DebugMenuID` (plain) | `GetValue` | `SetValue` |
| `SCR_DebugMenuID` (range) | `GetRangeValue` | `SetRangeValue` |
| `EDiagMenu` | `GetEngineValue` | `SetEngineValue` |

The handler checks for a repeated token and malformed fields, then checks token line one and the exact entry list. It refuses `toggle` on a range entry and a value that does not fit the entry's kind before checking Play mode. A fixed wrapper resolves the member name before any read or write. Toggle writes 1 if the old value was zero, otherwise 0. Each write calls the setter once and reads the value back.

`inPlayMode` is meaningful only after the Play check runs: a refusal for the token, request shape, entry list or kind before that check reports 0 whether or not Play is running.

The reply carries `status`, `message`, `inPlayMode`, `receipt`, `enumType`, `name`, `before`, `after` and `written`. Plain values are integer text; range values are finite numeric text and may have an exponent. Flags may be 1 or 0. Success requires matching echoes, Play mode, a valid initial read and, for a write, a matching read-back. A range read-back matches when the absolute difference is at most `0.0001 * max(1, abs(requested))`. If the reply is lost, use `get` to check the value rather than repeating the write. Write attempts log `EMCP_DIAG begin` and `EMCP_DIAG end` with their receipt.
