# References

The palette and component styling are recorded in [visual design](ui/visual-design.md).

The sources below informed individual choices. None of them is a required dependency.

- [nicobailon/pi-subagents](https://github.com/nicobailon/pi-subagents): background delegation tracked by job ID instead of by a message in the parent conversation.
- [tintinweb/pi-subagents](https://github.com/tintinweb/pi-subagents): an independent session per role and limits on nested delegation. Neul does not install both subagent packages.
- [pi-sec](https://github.com/HyeonuPark/pi-sec): its Pi Durable integration, HTTP and SSE interface, secret isolation and extension reload boundaries. Neul does not need its Linux service configuration.
- [oh-my-pi](https://github.com/can1357/oh-my-pi): editing and code navigation tools, with IDE features kept in optional extensions.
- [dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype): turning repository events into task proposals. External input suggests work; it does not authorize it.
