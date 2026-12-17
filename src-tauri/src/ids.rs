/// Generate a new row ID. CUID2 is the same family Prisma's `@default(cuid())`
/// uses, so every downstream consumer treats old and new IDs identically.
pub fn new_id() -> String {
    cuid2::create_id()
}
