import type { Command, Option } from "commander";

export const completionShells = ["zsh", "bash", "fish"] as const;
export type CompletionShell = typeof completionShells[number];

type Entry = { path: string; words: string[]; options: Option[] };
const quote = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'";

function entries(command: Command, path = command.name()): Entry[] {
  const help = command.createHelp();
  const children = help.visibleCommands(command);
  return [
    {
      path, options: help.visibleOptions(command),
      words: [
        ...children.flatMap(child => [child.name(), ...child.aliases()]),
        ...(command.name() === "completion" ? completionShells : []),
      ],
    },
    ...children.flatMap(child => [child.name(), ...child.aliases()].flatMap(name =>
      entries(child, path + " " + name))),
  ];
}

export function completionScript(command: Command, shell: CompletionShell): string {
  const catalog = entries(command);
  const paths = catalog.slice(1).map(entry => quote(entry.path));
  if (shell === "fish") {
    return [
      "function __ec_completion_path_is",
      "    set -l path ec",
      "    for word in (commandline -opc)[2..-1]",
      "        switch \"$path $word\"",
      "            case " + paths.join(" "),
      "                set path \"$path $word\"",
      "            case '*'",
      "                string match -q -- '-*' \"$word\"; or break",
      "        end",
      "    end",
      '    test "$path" = "$argv[1]"',
      "end",
      "complete -c ec -e",
      ...catalog.flatMap(({ path, words, options }) => {
        const complete = "complete -c ec -n " + quote('__ec_completion_path_is "' + path + '"');
        return [
          ...(words.length ? [complete + " -f -a " + quote(words.join(" "))] : []),
          ...options.map(option => [
            complete,
            option.short && "-s " + option.short.slice(1),
            option.long && "-l " + option.long.slice(2),
            (option.required || option.optional) && "-r",
            option.argChoices && "-f -a " + quote(option.argChoices.join(" ")),
          ].filter(Boolean).join(" ")),
        ];
      }),
    ].join("\n");
  }

  const zsh = shell === "zsh";
  return [
    ...(zsh ? ["#compdef ec", ""] : []),
    "_ec_completion() {",
    '  local command_path=ec word i candidates=""',
    zsh ? "  for ((i=2; i<CURRENT; i++)); do" : "  for ((i=1; i<COMP_CWORD; i++)); do",
    zsh ? '    word="$words[i]"' : '    word="${COMP_WORDS[i]}"',
    '    case "$command_path $word" in',
    "      " + paths.join("|") + ') command_path="$command_path $word" ;;',
    "      *) [[ $word == -* ]] || break ;;",
    "    esac",
    "  done",
    '  case "$command_path" in',
    ...catalog.map(({ path, words, options }) => "    " + quote(path) + ") candidates=" +
      quote([...words, ...options.flatMap(option => [option.short, option.long].filter(Boolean))].join(" ")) + " ;;"),
    "  esac",
    ...(zsh ? ['  compadd -- ${=candidates} || _files'] :
      ['  COMPREPLY=()', '  while IFS= read -r word; do COMPREPLY+=("$word"); done < <(compgen -W "$candidates" -- "${COMP_WORDS[COMP_CWORD]}")']),
    "}",
    ...(zsh ? [
      'if [[ "${funcstack[1]}" == _ec ]]; then',
      "  _ec_completion",
      "else",
      "  if (( ! $+functions[compdef] )); then autoload -Uz compinit; compinit -D; fi",
      "  compdef _ec_completion ec",
      "fi",
    ] : ["complete -o default -F _ec_completion ec"]),
  ].join("\n");
}
