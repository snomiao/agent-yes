fn main() {
    std::process::exit(lane::main_args(std::env::args_os().skip(1).collect(), None));
}
