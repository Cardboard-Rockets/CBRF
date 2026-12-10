# MySQL grammar provenance

The grammar and TypeScript support files are from the
[Oracle MySQL grammar](https://github.com/antlr/grammars-v4/tree/ed7602ed3793c0d64db51c3eec804d0803a0d87a/sql/mysql/Oracle)
at revision `ed7602ed3793c0d64db51c3eec804d0803a0d87a`.
The two grammar files have the upstream Antlr4ng target transformation applied
using that revision's `Antlr4ng/transformGrammar.py`. The TypeScript base classes
are from the same directory (whitespace-only cleanup in SqlModes.ts). The grammar's upstream README declares a
BSD-3-Clause license and the Oracle copyright preserved here.

CBRF generates TypeScript from this input using antlr-ng 1.0.10 at build time.
The output and the upstream support files are only used by the 2.0 SQL validator.
The separately installed antlr4ng 3.0.16 runtime has its own BSD-3-Clause notice.

CBRF tightens the single- and double-quote rules so a backslash escape cannot
be silently reinterpreted as a literal when escapes are enabled. Double-quoted
identifiers under ANSI_QUOTES use doubled quotes, not backslash escapes.
